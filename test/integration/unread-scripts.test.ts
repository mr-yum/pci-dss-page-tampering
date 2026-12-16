/**
 * Scripts that finish loading while the payment page navigates away, end to
 * end in real Chrome.
 *
 * The payment page's "Pay" click pulls in a handful of scripts and, in the
 * same handler, navigates on to a confirmation page (the shape of a click that
 * continues to 3-D Secure). The page server holds the confirmation response
 * back, so every script finishes loading while that navigation is under way.
 *
 * That is the window in which Chrome used to discard response bodies: every
 * one of these scripts failed `Network.getResponseBody` with "No resource with
 * given identifier found" (which Puppeteer reports as "Could not load response
 * body for this request. This might happen if the request is a preflight
 * request."), was dropped with a log line, and the run exited 0. With bodies
 * retained (`Network.configureDurableMessages`) every one of them is read,
 * hashed and compared like any other script on the payment page.
 *
 * The same holds inside a cross-site iframe — a card provider's hosted
 * fields navigating themselves on to a 3-D Secure challenge — which runs in
 * its own renderer behind its own DevTools session, so it needs the setting
 * on that session too (`frameBodyRetention`).
 *
 * A script request that never gets a response is a different matter: the
 * script never ran, so it is recorded as evidence and the run stays green.
 *
 * Drives `main.ts` as a subprocess through a `--mode detection` run against a
 * file:// inventory with no authorised scripts. Needs the Chrome that
 * Puppeteer installs; CI's `npm ci` provides it.
 */

import { execFileSync, spawn } from 'child_process'
import * as fs from 'fs'
import * as http from 'http'
import type { AddressInfo } from 'net'
import * as os from 'os'
import * as path from 'path'

import { ExitCode } from '../../src/types/cli.js'

const MAIN_PATH = path.join(__dirname, '../../src/main.ts')
const TSX_BIN = path.join(__dirname, '../../node_modules/.bin/tsx')
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.com' }

const LATE_SCRIPTS = ['/late-0.js', '/late-1.js', '/late-2.js', '/late-3.js']
// Two scripts that never arrive, requested by the final step so the workflow
// ends with them outstanding: one whose body never finishes arriving, one whose
// response never arrives at all. Chrome surfaces no response for a script until
// its body is complete, so the monitor sees both as requests still unanswered —
// and neither ever ran on the page.
const HUNG_BODY = '/hung-body.js'
const HUNG_HEADERS = '/hung-headers.js'

// Scripts a cross-site card frame pulls in as its own "Pay" handler navigates
// the frame on to its challenge page, which the server holds back so they all
// finish loading while that navigation is under way.
const FRAME_SDK = '/frame/sdk.js'
const FRAME_LATE_SCRIPTS = ['/frame/late-0.js', '/frame/late-1.js', '/frame/late-2.js']
// A script the card frame requests and never gets an answer for, before the
// page removes the frame altogether.
const FRAME_HUNG = '/frame/hung.js'

const checkoutPage = `<!doctype html><html><body><script src="/sdk.js"></script><span>Pay now</span>
<button onclick="for (const src of ${JSON.stringify(LATE_SCRIPTS).replaceAll('"', "'")}) { const s = document.createElement('script'); s.src = src; document.body.appendChild(s) } location.href = '/shop/confirm'">Pay</button>
</body></html>`
const confirmationPage = `<!doctype html><html><body><span>Confirmed</span>
<button onclick="for (const src of ['${HUNG_BODY}', '${HUNG_HEADERS}']) { const s = document.createElement('script'); s.src = src; document.body.appendChild(s) }">Load more</button>
</body></html>`

// The card frame is served by the same server under another host name:
// 127.0.0.1 and localhost are different sites, so under site isolation Chrome
// gives the frame a renderer — and a DevTools session — of its own. (Different
// ports alone are the same site, and the frame would stay in process.)
const cardFrame = `<!doctype html><html><body><span>Card</span><script src="${FRAME_SDK}"></script>
<script>addEventListener('message', (event) => { if (event.data === 'hang') { const s = document.createElement('script'); s.src = '${FRAME_HUNG}'; document.body.appendChild(s); return } for (const src of ${JSON.stringify(FRAME_LATE_SCRIPTS).replaceAll('"', "'")}) { const s = document.createElement('script'); s.src = src; document.body.appendChild(s) } location.href = '/frame/challenge' })</script>
</body></html>`
const framedCheckoutPage = (frameOrigin: string): string => `<!doctype html><html><body>
<iframe id="card" src="${frameOrigin}/frame/card" onload="document.getElementById('ready').textContent = 'Card ready'"></iframe><span id="ready"></span>
<button onclick="document.getElementById('card').contentWindow.postMessage('pay', '*')">Pay</button>
<button onclick="document.getElementById('card').contentWindow.postMessage('hang', '*')">Hang</button>
<button onclick="document.getElementById('card').remove()">Close card</button>
</body></html>`

// A module loader still at work as the workflow ends: the last step inserts the
// loader, which inserts the next module only after it has run, and so on — the
// shape of a payment provider's wallet frame loading its modules lazily. Between
// two links nothing is outstanding; the wait at the end of the workflow used to
// return in that gap and close the context under the next links.
const CHAIN_SCRIPTS = ['/chain/loader.js', '/chain/module-1.js', '/chain/module-2.js']
const insertAfter = (src: string, ms: number): string => `setTimeout(() => { const s = document.createElement('script'); s.src = '${src}'; document.body.appendChild(s) }, ${ms});`
// The last link inserts an inline script: inserted after the last step's
// inline scan, it is seen only by the scan that follows the drain.
const WALLET_INLINE_ID = 'wallet-ready'
const WALLET_READY = `const s = document.createElement('script'); s.id = '${WALLET_INLINE_ID}'; s.textContent = 'window.__walletReady = true;'; document.body.appendChild(s);`
const chainPage = `<!doctype html><html><body><span>Card ready</span>
<button onclick="const s = document.createElement('script'); s.src = '${CHAIN_SCRIPTS[0]}'; document.body.appendChild(s)">Load wallet</button>
</body></html>`

const script = (response: http.ServerResponse, url: string): void => {
  response.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' }).end(`window.__loaded=(window.__loaded||[]).concat(${JSON.stringify(url)});`)
}

type PageServer = http.Server & { release: () => void; cacheRequests: { path: string; status: number }[] }

const startServer = (): Promise<PageServer> =>
  new Promise((resolve) => {
    const held: http.ServerResponse[] = []
    const cacheRequests: PageServer['cacheRequests'] = []
    const server = http.createServer((request, response) => {
      const url = (request.url ?? '/').split('?')[0]!
      if (url === '/cached.js' || url === '/frame/cached.js') {
        const status = request.headers['if-none-match'] === '"sdk-v1"' ? 304 : 200
        cacheRequests.push({ path: url, status })
        return response.writeHead(status, { 'content-type': 'text/javascript', 'cache-control': 'public, max-age=300', etag: '"sdk-v1"' }).end(status === 200 ? 'window.cachedSDK = true;' : undefined)
      }
      if (url === '/revalidated.js' || url === '/max-age.js') {
        const status = request.headers['if-none-match'] === '"sdk-v1"' ? 304 : 200
        cacheRequests.push({ path: url, status })
        return response.writeHead(status, { 'content-type': 'text/javascript', 'cache-control': url === '/revalidated.js' ? 'no-cache' : 'public, max-age=300', etag: '"sdk-v1"' }).end(status === 200 ? 'window.cachedSDK = true;' : undefined)
      }
      if (url === '/shop/revalidation-cart' || url === '/shop/revalidation-pay')
        return response
          .writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
          .end('<script src="/revalidated.js"></script><script src="/max-age.js"></script><span>Card ready</span><button onclick="location.href=\'/shop/revalidation-pay\'">Checkout</button>')
      if (url === '/not-modified.js') return response.writeHead(304).end()
      if (url === '/frame/cached') return response.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }).end('<script src="/frame/cached.js"></script>')
      if (url === '/shop/cart' || url === '/shop/cached-pay') {
        const frameOrigin = `http://localhost:${(server.address() as AddressInfo).port}`
        return response
          .writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
          .end(`<script src="/cached.js"></script><iframe src="${frameOrigin}/frame/cached"></iframe><span>Card ready</span><button onclick="location.href='/shop/cached-pay'">Checkout</button>`)
      }
      if (url === '/shop/not-modified') return response.writeHead(200, { 'content-type': 'text/html' }).end('<script src="/not-modified.js"></script><span>Card ready</span>')
      if (url === '/sdk.js' || LATE_SCRIPTS.includes(url) || url === FRAME_SDK || FRAME_LATE_SCRIPTS.includes(url)) return script(response, url)
      if (url === '/shop/chain') return response.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }).end(chainPage)
      if (CHAIN_SCRIPTS.includes(url)) {
        const next = CHAIN_SCRIPTS[CHAIN_SCRIPTS.indexOf(url) + 1]
        return response.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' }).end(next === undefined ? WALLET_READY : insertAfter(next, 300))
      }
      if (url === '/shop/checkout') return response.writeHead(200, { 'content-type': 'text/html' }).end(checkoutPage)
      if (url === '/shop/framed-checkout') return response.writeHead(200, { 'content-type': 'text/html' }).end(framedCheckoutPage(`http://localhost:${(server.address() as AddressInfo).port}`))
      if (url === '/frame/card') return response.writeHead(200, { 'content-type': 'text/html' }).end(cardFrame)
      // Held back so the late scripts all finish while the navigation to this
      // page is in flight.
      if (url === '/shop/confirm') {
        setTimeout(() => response.writeHead(200, { 'content-type': 'text/html' }).end(confirmationPage), 500)
        return
      }
      // The same, for the card frame navigating itself on.
      if (url === '/frame/challenge') {
        setTimeout(() => response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html><body><span>Challenge</span></body></html>'), 500)
        return
      }
      // Headers now, body never: the read starts and never completes.
      if (url === HUNG_BODY) {
        response.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' })
        response.write('window.__hung = 1;')
        held.push(response)
        return
      }
      // Nothing at all: the request stays unanswered.
      if (url === HUNG_HEADERS || url === FRAME_HUNG) {
        held.push(response)
        return
      }
      return response.writeHead(404).end()
    })
    const release = (): void => {
      for (const response of held) response.destroy()
    }
    server.listen(0, '127.0.0.1', () => resolve(Object.assign(server, { release, cacheRequests })))
  })

type Scenario = 'navigation' | 'unanswered' | 'cross-site-frame' | 'removed-frame' | 'cache' | 'not-modified' | 'revalidation' | 'chain'

const stepsFor = (scenario: Scenario): object[] => {
  if (scenario === 'cache' || scenario === 'not-modified' || scenario === 'revalidation')
    return [
      ...(scenario === 'cache' || scenario === 'revalidation' ? [{ description: 'Checkout', waitFor: [{ type: 'button', identifier: 'Checkout' }], action: { type: 'click', waitForNavigation: true } }] : []),
      { description: 'Card entry ready', paymentPage: true, waitFor: [{ type: 'span', identifier: 'Card ready' }], action: { type: 'escape', delay: 300 } },
    ]

  if (scenario === 'chain')
    return [
      { description: 'Card entry ready', paymentPage: true, waitFor: [{ type: 'span', identifier: 'Card ready' }], action: { type: 'escape', delay: 300 } },
      // The workflow ends as soon as the loader is inserted.
      { description: 'Load wallet', waitFor: [{ type: 'button', identifier: 'Load wallet' }], action: { type: 'click' } },
    ]
  if (scenario === 'removed-frame') {
    return [
      { description: 'Card entry ready', paymentPage: true, waitFor: [{ type: 'span', identifier: 'Card ready' }], action: { type: 'escape', delay: 300 } },
      // Step 2: the card frame requests a script that is never answered...
      { description: 'Hang', waitFor: [{ type: 'button', identifier: 'Hang' }], action: { type: 'click', delay: 100, postActionDelay: 300 } },
      // ...a step passes with it outstanding...
      { description: 'Still waiting', waitFor: [{ type: 'button', identifier: 'Pay' }], action: { type: 'escape', delay: 100 } },
      // ...step 4 removes the frame with that request still outstanding...
      { description: 'Close card', waitFor: [{ type: 'button', identifier: 'Close card' }], action: { type: 'click', delay: 100, postActionDelay: 300 } },
      // ...and the workflow carries on for one more step, so the step the
      // frame went away in is neither the one that issued the request nor
      // the one the context closed in.
      { description: 'After the card', waitFor: [{ type: 'button', identifier: 'Hang' }], action: { type: 'escape', delay: 100 } },
    ]
  }
  if (scenario === 'cross-site-frame') {
    return [
      { description: 'Card entry ready', paymentPage: true, waitFor: [{ type: 'span', identifier: 'Card ready' }], action: { type: 'escape', delay: 300 } },
      // Hands the "Pay" to the card frame, which loads its late scripts and
      // navigates itself on; the page stays where it is.
      { description: 'Pay', waitFor: [{ type: 'button', identifier: 'Pay' }], action: { type: 'click', delay: 100, postActionDelay: 1500 } },
    ]
  }
  return [
    { description: 'Card entry ready', paymentPage: true, waitFor: [{ type: 'span', identifier: 'Pay now' }], action: { type: 'escape', delay: 300 } },
    { description: 'Pay', waitFor: [{ type: 'button', identifier: 'Pay' }], action: { type: 'click', delay: 100 } },
    { description: 'Confirmation', waitFor: [{ type: 'span', identifier: 'Confirmed' }], action: { type: 'escape', delay: 300 } },
    // The last step issues the two requests that are never answered, and the
    // workflow ends with them outstanding.
    ...(scenario === 'unanswered' ? [{ description: 'Load more', waitFor: [{ type: 'button', identifier: 'Load more' }], action: { type: 'click', delay: 100, postActionDelay: 300 } }] : []),
  ]
}

const createFixtureRepo = (base: string, scenario: Scenario): string => {
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'pci-unread-scripts-repo-'))
  fs.mkdirSync(path.join(repoPath, 'targets'))
  fs.mkdirSync(path.join(repoPath, 'workflows'))
  fs.writeFileSync(path.join(repoPath, 'workflows/pay.json'), JSON.stringify({ steps: stepsFor(scenario) }))
  const checkoutUrl = `${base}${scenario === 'revalidation' ? '/shop/revalidation-cart' : scenario === 'cache' ? '/shop/cart' : scenario === 'not-modified' ? '/shop/not-modified' : scenario === 'chain' ? '/shop/chain' : scenario === 'cross-site-frame' || scenario === 'removed-frame' ? '/shop/framed-checkout' : '/shop/checkout'}`
  const inventory = {
    target: {
      workflows: [
        {
          id: 'pay',
          inventory: { type: 'inventory', name: 'Shop staging', url: checkoutUrl, workflow: 'pay.json' },
          detection: { type: 'detection', name: 'Shop production', url: checkoutUrl, workflow: 'pay.json' },
        },
      ],
    },
    alerts: {
      inventory: { newScriptIdentified: { destination: '#i' }, newHeaderIdentified: { destination: '#i' } },
      detection: { newScriptDetected: { destination: '#d' }, scriptMismatchDetected: { destination: '#d' }, newHeaderDetected: { destination: '#d' } },
      successNotification: { destination: '#s' },
    },
    scripts: [],
    headers: [],
  }
  fs.writeFileSync(path.join(repoPath, 'targets/shop.json'), JSON.stringify(inventory, null, 2))
  const git = (args: string[]) => execFileSync('git', args, { cwd: repoPath, env: gitEnv, stdio: 'ignore' })
  git(['init', '--initial-branch=main'])
  git(['add', '.'])
  git(['commit', '-m', 'fixture'])
  return repoPath
}

type Row = { name: string; scope?: string; status: string }
type Unread = { url: string; scope?: string; resourceType: string; status: number; step: number; documentUrl: string | null; reason: string }
type Unanswered = { url: string; scope?: string; step: number; reason: string; detachedAtStep?: number; detachedFrameUrl?: string }
type ReportTarget = { workflowId: string; scripts: Row[]; unreadScripts: Unread[]; unansweredRequests: Unanswered[] }
type Report = { run: { status: string }; summary: { scriptsUnread: number; requestsUnanswered: number }; targets: ReportTarget[] }
type Run = { server: PageServer; repoPath: string; workDir: string; output: string; status: number | null; report: Report }

const runDetection = async (scenario: Scenario): Promise<Run> => {
  const server = await startServer()
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const repoPath = createFixtureRepo(base, scenario)
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pci-unread-scripts-cwd-'))
  const reportDir = path.join(workDir, 'reports')
  let output = ''

  // Asynchronous: the page server lives in this process and must keep serving.
  const status = await new Promise<number | null>((resolve, reject) => {
    const args = [
      TSX_BIN,
      scenario === 'revalidation' ? path.join(__dirname, '__fixtures__/cached-scripts-driver.ts') : MAIN_PATH,
      '--mode',
      'detection',
      '--repo',
      `file://${repoPath}`,
      '--git-token',
      'dummy-token',
      '--report-dir',
      reportDir,
    ]
    const child = spawn('sh', ['-c', `${args.map((part) => `'${part}'`).join(' ')} 2>&1`], { env: { ...process.env, NODE_ENV: 'test' }, cwd: workDir })
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (output += chunk))
    const timer = setTimeout(() => child.kill('SIGKILL'), 200_000)
    child.on('error', reject)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve(code)
    })
  })

  const report: Report = JSON.parse(fs.readFileSync(path.join(reportDir, 'detection', 'report.json'), 'utf8'))
  return { server, repoPath, workDir, output, status, report }
}

const stop = async (run: Run): Promise<void> => {
  run.server.release()
  await new Promise<void>((resolve) => run.server.close(() => resolve()))
  for (const dir of [run.repoPath, run.workDir]) fs.rmSync(dir, { recursive: true, force: true })
}

const comparedPaths = (target: ReportTarget): string[] => target.scripts.map((row) => `${new URL(row.name).pathname}:${row.scope ?? 'unscoped'}:${row.status}`).sort()

describe('scripts that finish loading as the payment page navigates away', () => {
  jest.setTimeout(240_000)
  let run: Run

  beforeAll(async () => {
    run = await runDetection('navigation')
  })
  afterAll(() => stop(run))

  it('reads, hashes and compares every script, on the payment page, instead of losing their bodies', () => {
    const target = run.report.targets.find((candidate) => candidate.workflowId === 'pay')!
    expect(comparedPaths(target)).toEqual([...LATE_SCRIPTS, '/sdk.js'].map((script) => `${script}:payment:unknown`).sort())
    expect(target.unreadScripts).toEqual([])
    expect(run.output).not.toContain('Could not read the body of script')
  })

  it('finishes as a complete run that exits 0', () => {
    expect(run.report.run.status).toBe('complete')
    expect(run.report.summary.scriptsUnread).toBe(0)
    expect(run.output).toContain('[Console Alert -> Success]: Workflow execution completed successfully')
    expect(run.status).toBe(ExitCode.Success)
  })
})

// Inside a cross-site iframe. Removing the per-frame retention (the
// `retainFrameBodies` calls in `detectAttempt`) makes every late frame script
// fail with the production error — "Could not load response body for this
// request" — and the run exit 2 with each one named under Scripts Not Read.
describe('scripts that finish loading as a cross-site payment frame navigates itself away', () => {
  jest.setTimeout(240_000)
  let run: Run

  beforeAll(async () => {
    run = await runDetection('cross-site-frame')
  })
  afterAll(() => stop(run))

  it("reads, hashes and compares every one of the frame's scripts instead of losing their bodies", () => {
    const target = run.report.targets.find((candidate) => candidate.workflowId === 'pay')!
    expect(comparedPaths(target)).toEqual([...FRAME_LATE_SCRIPTS, FRAME_SDK].map((script) => `${script}:payment:unknown`).sort())
    for (const row of target.scripts) expect(new URL(row.name).hostname).toBe('localhost')
    expect(target.unreadScripts).toEqual([])
    expect(run.output).not.toContain('Could not read the body of script')
  })

  it('finishes as a complete run that exits 0', () => {
    expect(run.report.run.status).toBe('complete')
    expect(run.report.summary.scriptsUnread).toBe(0)
    expect(run.status).toBe(ExitCode.Success)
  })
})

// The workflow ends with one script still streaming its body and one whose
// response never comes. The run waits its deadline for both, then records each
// exactly once as an unanswered request — evidence, not a finding: a script
// whose response never arrived never ran on the page, so nothing went
// unexamined and the run stays green, naming both for a human to look at.
describe('script requests that are never answered', () => {
  jest.setTimeout(240_000)
  let run: Run

  beforeAll(async () => {
    run = await runDetection('unanswered')
  })
  afterAll(() => stop(run))

  it('records each request once, on the payment page, as unanswered rather than unread', () => {
    const target = run.report.targets.find((candidate) => candidate.workflowId === 'pay')!
    const unanswered = [...target.unansweredRequests].sort((a, b) => a.url.localeCompare(b.url))
    expect(unanswered.map((request) => `${new URL(request.url).pathname}:${request.scope ?? 'unscoped'}`)).toEqual([`${HUNG_BODY}:payment`, `${HUNG_HEADERS}:payment`])
    for (const request of unanswered) expect(request).toMatchObject({ step: 4, reason: expect.stringContaining('no response had arrived') })
    expect(target.unreadScripts).toEqual([])
  })

  it('still compares every script it did read', () => {
    const target = run.report.targets.find((candidate) => candidate.workflowId === 'pay')!
    expect(comparedPaths(target)).toEqual([...LATE_SCRIPTS, '/sdk.js'].map((script) => `${script}:payment:unknown`).sort())
  })

  it('names them in the run summary as evidence, keeps the run complete and exits 0', () => {
    expect(run.report.run.status).toBe('complete')
    expect(run.report.summary).toMatchObject({ scriptsUnread: 0, requestsUnanswered: 2 })
    expect(run.output).toContain('[Console Alert -> Success]: Workflow execution completed successfully')
    expect(run.output).toContain('Script Requests Unanswered')
    expect(run.output).toContain(HUNG_BODY)
    expect(run.output).toContain(HUNG_HEADERS)
    expect(run.output).not.toContain('Scripts Not Read')
    expect(run.status).toBe(ExitCode.Success)
  })
})

// A cross-site frame removed by the page while one of its script requests is
// still outstanding. Puppeteer reports that request neither finished nor
// failed — only the frame detaching — so without the framedetached hook the
// run would hold for the whole 15 s deadline and then list it as merely late.
// It never ran: listed as evidence with the detached-frame reason, exit 0.
describe('a cross-site frame removed while one of its script requests is outstanding', () => {
  jest.setTimeout(240_000)
  let run: Run

  beforeAll(async () => {
    run = await runDetection('removed-frame')
  })
  afterAll(() => stop(run))

  it('lists the request as unanswered because its frame was detached, not because the deadline ran out', () => {
    const target = run.report.targets.find((candidate) => candidate.workflowId === 'pay')!
    expect(target.unansweredRequests.map((request) => `${new URL(request.url).hostname}${new URL(request.url).pathname}`)).toEqual([`localhost${FRAME_HUNG}`])
    expect(target.unansweredRequests[0]!.reason).toContain('its frame was detached')
    expect(target.unansweredRequests[0]!.reason).not.toContain('15s')
    expect(target.unreadScripts).toEqual([])
  })

  // Issued in step 2, the frame removed in step 4, the workflow ending in
  // step 5: the record names the step the frame went away in — not the one
  // that issued the request (which it would if the step were read when the
  // request was tracked), nor the last — and the frame, redacted.
  it('records the step the frame was removed in, and the frame, apart from the step that issued the request', () => {
    const target = run.report.targets.find((candidate) => candidate.workflowId === 'pay')!
    const [request] = target.unansweredRequests
    expect(request).toMatchObject({ step: 2, detachedAtStep: 4, detachedFrameUrl: `${new URL(request!.url).origin}/frame/card` })
    expect(run.output).toContain(`issued at step 2, frame detached at step 4 (${new URL(request!.url).origin}/frame/card)`)
  })

  it('does not spend the 15 s deadline on it, and finishes as a complete run that exits 0', () => {
    expect(run.output).not.toContain('no response had arrived 15s')
    expect(run.report.run.status).toBe('complete')
    expect(run.status).toBe(ExitCode.Success)
  })
})

// Each link of the chain arrives 300 ms after the one before it ran, well
// inside the quiet window the end-of-workflow wait now waits out. Without that
// window (settle returning the moment nothing is outstanding) the modules are
// cut off: never requested, or read as the context closes and recorded unread.
describe('a chain of script loads still going as the workflow ends', () => {
  jest.setTimeout(240_000)
  let run: Run

  beforeAll(async () => {
    run = await runDetection('chain')
  })
  afterAll(() => stop(run))

  it('waits the chain out and compares every link, on the payment page', () => {
    const target = run.report.targets.find((candidate) => candidate.workflowId === 'pay')!
    const external = { ...target, scripts: target.scripts.filter((row) => !row.name.startsWith('inline_script/')) }
    expect(comparedPaths(external)).toEqual(CHAIN_SCRIPTS.map((script) => `${script}:payment:unknown`).sort())
    expect(target.unreadScripts).toEqual([])
    expect(target.unansweredRequests).toEqual([])
  })

  it('scans for inline scripts once more after the wait, so one the last link inserted is compared too', () => {
    const target = run.report.targets.find((candidate) => candidate.workflowId === 'pay')!
    expect(target.scripts.filter((row) => row.name === `inline_script/${WALLET_INLINE_ID}`).map((row) => `${row.scope ?? 'unscoped'}:${row.status}`)).toEqual(['payment:unknown'])
  })

  it('finishes as a complete run that exits 0', () => {
    expect(run.report.run.status).toBe('complete')
    expect(run.status).toBe(ExitCode.Success)
  })
})

describe('cached and revalidated payment scripts', () => {
  jest.setTimeout(240_000)

  it('fetches fresh bodies in both documents and cross-site frames, keeping the payment copies', async () => {
    const run = await runDetection('cache')
    try {
      expect(run.server.cacheRequests.sort((a, b) => a.path.localeCompare(b.path))).toEqual([
        { path: '/cached.js', status: 200 },
        { path: '/cached.js', status: 200 },
        { path: '/frame/cached.js', status: 200 },
        { path: '/frame/cached.js', status: 200 },
      ])
      expect(comparedPaths(run.report.targets[0]!)).toEqual(['/cached.js:outside_payment:unknown', '/cached.js:payment:unknown', '/frame/cached.js:outside_payment:unknown', '/frame/cached.js:payment:unknown'])
      expect(run.report.targets[0]!.unreadScripts).toEqual([])
      expect(run.report.targets[0]!.unansweredRequests).toEqual([])
      expect(run.report.run.status).toBe('complete')
      expect(run.status).toBe(ExitCode.Success)
    } finally {
      await stop(run)
    }
  })

  it('accounts for a real revalidation once and compares a max-age cached 200 in both documents', async () => {
    const run = await runDetection('revalidation')
    try {
      expect([...run.server.cacheRequests].sort((a, b) => a.path.localeCompare(b.path) || a.status - b.status)).toEqual([
        { path: '/max-age.js', status: 200 },
        { path: '/revalidated.js', status: 200 },
        { path: '/revalidated.js', status: 304 },
      ])
      const responses = run.output
        .split('\n')
        .filter((line) => line.startsWith('CACHE_RESPONSE '))
        .map((line) => JSON.parse(line.slice('CACHE_RESPONSE '.length)))
      expect(responses.sort((a, b) => `${a.document}${a.path}`.localeCompare(`${b.document}${b.path}`))).toEqual([
        { path: '/max-age.js', document: '/shop/revalidation-cart', status: 200, fromCache: false },
        { path: '/revalidated.js', document: '/shop/revalidation-cart', status: 200, fromCache: false },
        { path: '/max-age.js', document: '/shop/revalidation-pay', status: 200, fromCache: true },
        { path: '/revalidated.js', document: '/shop/revalidation-pay', status: 304, fromCache: false },
      ])
      const target = run.report.targets[0]!
      expect(comparedPaths(target)).toEqual(['/max-age.js:outside_payment:unknown', '/max-age.js:payment:unknown', '/revalidated.js:outside_payment:unknown'])
      expect(target.unreadScripts).toEqual([
        {
          url: `http://127.0.0.1:${(run.server.address() as AddressInfo).port}/revalidated.js`,
          resourceType: 'script',
          status: 304,
          step: 1,
          documentUrl: `http://127.0.0.1:${(run.server.address() as AddressInfo).port}/shop/revalidation-pay`,
          scope: 'payment',
          reason: 'HTTP 304 carried no script body, so any cached copy that ran was not verified',
        },
      ])
      expect(target.unansweredRequests).toEqual([])
      expect(run.report.summary.scriptsUnread).toBe(1)
      expect(run.report.run.status).toBe('partial')
      expect(run.output).toContain('Scripts Not Read')
      expect(run.status).toBe(ExitCode.ExecutionError)
    } finally {
      await stop(run)
    }
  })

  it('records an unexpected 304 on the payment page as unread and exits 2', async () => {
    const run = await runDetection('not-modified')
    try {
      const target = run.report.targets[0]!
      expect(target.scripts).toEqual([])
      expect(target.unreadScripts).toEqual([
        {
          url: `http://127.0.0.1:${(run.server.address() as AddressInfo).port}/not-modified.js`,
          resourceType: 'script',
          status: 304,
          step: 0,
          documentUrl: `http://127.0.0.1:${(run.server.address() as AddressInfo).port}/shop/not-modified`,
          scope: 'payment',
          reason: 'HTTP 304 carried no script body, so any cached copy that ran was not verified',
        },
      ])
      expect(target.unansweredRequests).toEqual([])
      expect(run.report.summary.scriptsUnread).toBe(1)
      expect(run.report.run.status).toBe('partial')
      expect(run.output).toContain('Scripts Not Read')
      expect(run.status).toBe(ExitCode.ExecutionError)
    } finally {
      await stop(run)
    }
  })
})
