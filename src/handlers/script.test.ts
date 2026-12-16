import type { Frame, HTTPRequest, HTTPResponse } from 'puppeteer'

import type { ScriptInfo, UnreadScriptResponse } from '../types/script.js'
import { createSha256Hash } from '../utils/hash.js'
import { PendingScriptReads, recordUnreadScript, SCRIPT_BODY_WITHOUT_RESPONSE_REASON, SCRIPT_READ_LATE_REASON, SCRIPT_REQUEST_FRAME_DETACHED_REASON, scriptResponseHandler } from './script.js'

type MockInitiator = { type?: string; url?: string; stack?: { callFrames: { url?: string }[] } }

function scriptResponse(content: string, url = 'https://cdn.example.com/app.js', initiator?: MockInitiator, frameUrl?: string): HTTPResponse {
  return {
    request: () => ({
      resourceType: () => 'script',
      initiator: () => initiator,
      frame: () => (frameUrl !== undefined ? { url: () => frameUrl } : null),
    }),
    ok: () => true,
    status: () => 200,
    url: () => url,
    text: async () => content,
  } as unknown as HTTPResponse
}

const EVICTED = 'Could not load response body for this request. This might happen if the request is a preflight request.'

/** A script response whose body Chrome no longer holds, as after a navigation away from its document. */
function unreadableResponse(url = 'https://cdn.example.com/pay.js?token=secret', reason = EVICTED, status = 200): HTTPResponse {
  return {
    request: () => ({ resourceType: () => 'script', initiator: () => undefined, frame: () => null }),
    ok: () => true,
    status: () => status,
    url: () => url,
    text: async () => {
      throw new Error(reason)
    },
  } as unknown as HTTPResponse
}

describe('scriptResponseHandler', () => {
  describe('a revalidated script', () => {
    beforeEach(() => jest.spyOn(console, 'error').mockImplementation())
    afterEach(() => jest.restoreAllMocks())

    const reason = 'HTTP 304 carried no script body, so any cached copy that ran was not verified'

    it.each([false, true])('records a 304 as unread in its own document (earlier 200: %s)', async (earlierBody) => {
      const scripts: ScriptInfo[] = []
      const unread: UnreadScriptResponse[] = []
      if (earlierBody) await scriptResponseHandler(scriptResponse('sdk'), scripts, 'loader-cart')
      const before = structuredClone(scripts)
      const text = jest.fn().mockResolvedValue('must not compare a 304 body')
      const request = scriptResponse('').request()
      const response = { ...scriptResponse(''), request: () => request, ok: () => false, status: () => 304, text } as unknown as HTTPResponse
      const reads = new PendingScriptReads()
      reads.trackRequest(response.request(), 9, () => 'loader-pay')
      const read = scriptResponseHandler(response, scripts, 'loader-pay', { unread, step: 9 })
      reads.track(read, response, 'loader-pay', 9)
      await read

      expect(unread).toEqual([{ url: response.url(), resourceType: 'script', status: 304, reason, document: 'loader-pay', step: 9 }])
      expect(scripts).toEqual(before)
      expect(text).not.toHaveBeenCalled()
      expect(await reads.settle(10, { reading: 'reading', unanswered: 'unanswered' })).toEqual([])
      expect(reads.unansweredRequests()).toEqual([])
    })

    it('keeps a late 304 pending until its handler has accounted for it, then removes unanswered evidence', async () => {
      const reads = new PendingScriptReads()
      const request = { resourceType: () => 'script', url: () => 'https://cdn.example.com/app.js', frame: () => null } as unknown as HTTPRequest
      reads.trackRequest(request, 3, () => 'loader-pay')
      const reasons = { reading: 'still being handled', unanswered: 'unanswered' }
      await reads.settle(1, reasons)
      expect(reads.unansweredRequests()).toEqual([{ url: request.url(), resourceType: 'script', document: 'loader-pay', step: 3, reason: 'unanswered' }])

      const response = { ...scriptResponse(''), request: () => request, ok: () => false, status: () => 304 } as unknown as HTTPResponse
      let release!: () => void
      const read = new Promise<void>((resolve) => {
        release = resolve
      })
      reads.track(read, response, 'loader-pay', 4)
      expect(await reads.settle(1, reasons)).toEqual([{ url: request.url(), resourceType: 'script', status: 304, document: 'loader-pay', step: 4, reason: reasons.reading }])

      const scripts: ScriptInfo[] = []
      const unread: UnreadScriptResponse[] = []
      await scriptResponseHandler(response, scripts, 'loader-pay', { unread, step: 4, sealed: () => true })
      release()
      expect(await reads.settle(10, reasons)).toEqual([])
      expect(reads.unansweredRequests()).toEqual([])
      expect(scripts).toEqual([])
      expect(unread).toEqual([{ url: request.url(), resourceType: 'script', status: 304, document: 'loader-pay', step: 4, reason }])
    })

    it('compares an unchanged cached 200 in each document', async () => {
      const scripts: ScriptInfo[] = []
      const unread: UnreadScriptResponse[] = []
      const response = { ...scriptResponse('sdk'), fromCache: () => true } as unknown as HTTPResponse
      for (const document of ['loader-cart', 'loader-pay']) await scriptResponseHandler(response, scripts, document, { unread, step: 9 })

      expect(scripts).toEqual(['loader-cart', 'loader-pay'].map((document) => ({ source: { type: 'external', url: response.url(), content: 'sdk', frameReadings: { issuedTracked: false } }, hash: createSha256Hash('sdk'), document })))
      expect(unread).toEqual([])
    })

    it('ignores a non-script 304', async () => {
      const scripts: ScriptInfo[] = []
      const unread: UnreadScriptResponse[] = []
      const text = jest.fn()
      const response = { ...scriptResponse(''), request: () => ({ resourceType: () => 'document' }), status: () => 304, ok: () => false, text } as unknown as HTTPResponse
      await scriptResponseHandler(response, scripts, 'loader-pay', { unread, step: 9 })
      expect(scripts).toEqual([])
      expect(unread).toEqual([])
      expect(text).not.toHaveBeenCalled()
    })
  })

  describe('an empty successful script body', () => {
    beforeEach(() => {
      jest.spyOn(console, 'error').mockImplementation()
      jest.spyOn(console, 'log').mockImplementation()
    })
    afterEach(() => jest.restoreAllMocks())

    it.each([
      { length: '12', cached: false, unreadExpected: true },
      { length: '0', cached: true, unreadExpected: true },
      { length: undefined, cached: true, unreadExpected: true },
      { length: '0', cached: false, unreadExpected: false },
      { length: undefined, cached: false, unreadExpected: false },
    ])('accounts for an empty body with content-length $length and cached $cached', async ({ length, cached, unreadExpected }) => {
      const scripts: ScriptInfo[] = []
      await scriptResponseHandler(scriptResponse('sdk'), scripts, 'loader-cart')
      const before = structuredClone(scripts)
      const unread: UnreadScriptResponse[] = []
      const response = { ...scriptResponse(''), headers: () => (length === undefined ? {} : { 'content-length': length }), fromCache: () => cached } as unknown as HTTPResponse
      await scriptResponseHandler(response, scripts, 'loader-pay', { unread, step: 9 })

      expect(scripts).toEqual(before)
      expect(unread).toEqual(
        unreadExpected ? [{ url: response.url(), resourceType: 'script', status: 200, document: 'loader-pay', step: 9, reason: 'the script body read as empty despite a positive content-length or a cached response' }] : [],
      )
      if (unreadExpected) {
        expect(console.error).toHaveBeenCalledWith(`Could not verify script https://cdn.example.com/app.js (HTTP 200, step 9, document loader-pay); it was not compared and is recorded as unread: ${unread[0]!.reason}`)
        expect(console.log).not.toHaveBeenCalled()
      } else {
        expect(console.error).not.toHaveBeenCalled()
        expect(console.log).toHaveBeenCalledWith('Script https://cdn.example.com/app.js (HTTP 200, step 9, document loader-pay) has an empty body; there is no script content to compare.')
      }
    })
  })

  describe('a script whose body cannot be read', () => {
    let consoleError: jest.SpyInstance
    beforeEach(() => {
      consoleError = jest.spyOn(console, 'error').mockImplementation()
    })
    afterEach(() => consoleError.mockRestore())

    // The production defect: the script vanished from the run with a log line
    // that did not even name it, and the run went green.
    it('is recorded with its URL, type, status, reason, document and the step it arrived in', async () => {
      const detectedScripts: ScriptInfo[] = []
      const unread: UnreadScriptResponse[] = []

      await scriptResponseHandler(unreadableResponse(), detectedScripts, 'loader-checkout', { unread, step: 5 })

      expect(detectedScripts).toEqual([])
      expect(unread).toEqual([{ url: 'https://cdn.example.com/pay.js?token=secret', resourceType: 'script', status: 200, reason: EVICTED, document: 'loader-checkout', step: 5 }])
    })

    it('logs the script by origin and path, with its document and step', async () => {
      await scriptResponseHandler(unreadableResponse(), [], 'loader-checkout', { unread: [], step: 5 })

      const line = String(consoleError.mock.calls[0]?.[0])
      expect(line).toContain('https://cdn.example.com/pay.js')
      expect(line).not.toContain('token=secret')
      expect(line).toContain('step 5')
      expect(line).toContain('document loader-checkout')
      expect(line).toContain(EVICTED)
    })

    it('leaves an unattributed unread script without a document, which keeps it in payment scope', async () => {
      const unread: UnreadScriptResponse[] = []
      await scriptResponseHandler(unreadableResponse(), [], undefined, { unread, step: 0 })
      expect(unread[0]).not.toHaveProperty('document')
    })

    it('records the same failure on the same document once', async () => {
      const unread: UnreadScriptResponse[] = []
      await scriptResponseHandler(unreadableResponse(), [], 'loader-checkout', { unread, step: 5 })
      await scriptResponseHandler(unreadableResponse(), [], 'loader-checkout', { unread, step: 5 })
      await scriptResponseHandler(unreadableResponse(), [], 'loader-confirm', { unread, step: 6 })
      expect(unread.map((record) => record.document)).toEqual(['loader-checkout', 'loader-confirm'])
    })

    // The deadline records a read as unfinished; closing the context then makes
    // the same read fail with a different reason. One gap, one record.
    it('records the same script once however many reasons it fails for', async () => {
      const unread: UnreadScriptResponse[] = []
      await scriptResponseHandler(unreadableResponse(undefined, 'the response body was still being read 15s after the workflow finished'), [], 'loader-checkout', { unread, step: 5 })
      await scriptResponseHandler(unreadableResponse(undefined, 'Session closed. Most likely the page has been closed.'), [], 'loader-checkout', { unread, step: 5 })
      expect(unread).toHaveLength(1)
      expect(unread[0]?.reason).toBe('the response body was still being read 15s after the workflow finished')
    })
  })

  // Once the run has drained its reads and is building its summary, a body
  // that lands late must neither be compared (the summary would not include
  // it consistently) nor vanish.
  describe('once the run is sealed', () => {
    let consoleError: jest.SpyInstance
    beforeEach(() => {
      consoleError = jest.spyOn(console, 'error').mockImplementation()
    })
    afterEach(() => consoleError.mockRestore())

    it('records a body that finishes reading late as unread instead of comparing it', async () => {
      const detectedScripts: ScriptInfo[] = []
      const unread: UnreadScriptResponse[] = []
      await scriptResponseHandler(scriptResponse('body', 'https://cdn.example.com/late.js'), detectedScripts, 'loader-confirm', { unread, step: 6, sealed: () => true })
      expect(detectedScripts).toEqual([])
      expect(unread).toEqual([{ url: 'https://cdn.example.com/late.js', resourceType: 'script', status: 200, reason: SCRIPT_READ_LATE_REASON, document: 'loader-confirm', step: 6 }])
      expect(String(consoleError.mock.calls[0]?.[0])).toContain('recorded as unread')
    })

    it('still compares a body that is read before the run is sealed', async () => {
      const detectedScripts: ScriptInfo[] = []
      await scriptResponseHandler(scriptResponse('body'), detectedScripts, 'loader-confirm', { unread: [], step: 6, sealed: () => false })
      expect(detectedScripts).toHaveLength(1)
    })

    it('does not record a script twice when the deadline recorded it and the closing context fails it again', async () => {
      const atDeadline: UnreadScriptResponse = {
        url: 'https://cdn.example.com/pay.js?token=secret',
        resourceType: 'script',
        status: 200,
        reason: 'the response body was still being read 15s after the workflow finished',
        document: 'loader-checkout',
        step: 5,
      }
      const unread: UnreadScriptResponse[] = [atDeadline]
      await scriptResponseHandler(unreadableResponse(undefined, 'Session closed. Most likely the page has been closed.'), [], 'loader-checkout', { unread, step: 5, sealed: () => true })
      expect(unread).toEqual([atDeadline])
    })
  })

  describe('PendingScriptReads', () => {
    const UNANSWERED = 'no response had arrived 15s after the workflow finished'
    const READING = 'the response body was still being read 15s after the workflow finished'
    const REASONS = { reading: READING, unanswered: UNANSWERED }

    function scriptRequest(url = 'https://cdn.example.com/late.js?sig=abc', resourceType = 'script', frame: Frame | null = null, id = `req-${url}`, response: HTTPResponse | null = null): HTTPRequest {
      return { resourceType: () => resourceType, url: () => url, frame: () => frame, id, response: () => response } as unknown as HTTPRequest
    }

    /** A response to `request` whose body read never settles — what Puppeteer does when the read's session disconnects. */
    const neverReadResponse = (request: HTTPRequest, url = 'https://cdn.example.com/late.js'): HTTPResponse =>
      ({ ...scriptResponse('never', url), request: () => request, text: () => new Promise<string>(() => undefined) }) as unknown as HTTPResponse

    it('returns nothing once every tracked read has settled', async () => {
      const reads = new PendingScriptReads()
      const response = scriptResponse('body')
      reads.track(scriptResponseHandler(response, []), response, 'loader-checkout', 2)
      expect(await reads.settle(1000, REASONS)).toEqual([])
      expect(reads.unansweredRequests()).toEqual([])
    })

    // A read still in flight when the workflow ends would otherwise either be
    // cut off by the context closing or land after the run was summarised.
    it('returns the reads still pending at the deadline as unread, with the reading reason', async () => {
      const reads = new PendingScriptReads()
      const response = { ...scriptResponse('never'), status: () => 200, url: () => 'https://cdn.example.com/slow.js', text: () => new Promise<string>(() => undefined) } as unknown as HTTPResponse
      reads.track(scriptResponseHandler(response, []), response, 'loader-checkout', 7)

      expect(await reads.settle(10, REASONS)).toEqual([{ url: 'https://cdn.example.com/slow.js', resourceType: 'script', status: 200, reason: READING, step: 7, document: 'loader-checkout' }])
      expect(reads.unansweredRequests()).toEqual([])
    })

    // A response can arrive, and start a read, while settle is already
    // waiting on earlier reads: it must get its own chance to finish.
    it('waits for reads that start while it is already waiting', async () => {
      const reads = new PendingScriptReads()
      let releaseFirst: () => void = () => undefined
      const first = new Promise<void>((resolve) => (releaseFirst = resolve))
      const firstResponse = { ...scriptResponse('a'), url: () => 'https://cdn.example.com/first.js' } as unknown as HTTPResponse
      reads.track(first, firstResponse, undefined, 3)

      const settled = reads.settle(1000, REASONS)
      const lateResponse = { ...scriptResponse('b'), url: () => 'https://cdn.example.com/late.js' } as unknown as HTTPResponse
      const late = new Promise<void>((resolve) => setTimeout(resolve, 50))
      reads.track(late, lateResponse, undefined, 3)
      releaseFirst()

      expect(await settled).toEqual([])
    })

    // A module loader reads one module, runs it, then requests the next: for a
    // moment nothing is outstanding. Returning then sealed the run and closed
    // the context under the next links, whose bodies went unread.
    describe('with a quiet window', () => {
      const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

      it('waits for the next link of a chain requested after everything had settled', async () => {
        const reads = new PendingScriptReads()
        const compared: ScriptInfo[] = []
        const first = scriptResponse('first', 'https://cdn.example.com/loader.js')
        reads.track(scriptResponseHandler(first, compared), first, 'loader-pay', 12)
        const settling = reads.settle(5000, REASONS, { quietMs: 150 })
        let settled = false
        void settling.then(() => (settled = true))

        // The loader's read has settled; the next module is requested after it ran.
        await sleep(60)
        const request = scriptRequest('https://cdn.example.com/module-1.js')
        reads.trackRequest(request, 12, () => 'loader-pay')
        await sleep(60)
        expect(settled).toBe(false)
        const next = { ...scriptResponse('next', 'https://cdn.example.com/module-1.js'), request: () => request } as unknown as HTTPResponse
        reads.track(scriptResponseHandler(next, compared), next, 'loader-pay', 12)

        expect(await settling).toEqual([])
        expect(compared.map((script) => (script.source.type === 'external' ? script.source.url : undefined))).toEqual(['https://cdn.example.com/loader.js', 'https://cdn.example.com/module-1.js'])
        expect(reads.unansweredRequests()).toEqual([])
      })

      it('returns once nothing has started or finished for the window, and not before', async () => {
        const reads = new PendingScriptReads()
        const started = Date.now()
        expect(await reads.settle(5000, REASONS, { quietMs: 100 })).toEqual([])
        expect(Date.now() - started).toBeGreaterThanOrEqual(90)
        expect(Date.now() - started).toBeLessThan(1000)
      })

      /** Resolves to whether `settling` has settled after `ms`. */
      const settledAfter = async (settling: Promise<unknown>, ms: number): Promise<boolean> => {
        let settled = false
        void settling.then(() => (settled = true))
        await sleep(ms)
        return settled
      }

      // A page quiet for a while before its last action must not read as
      // already quiet: the chain that action starts has not been requested yet.
      it('counts the window from the start of the wait, not from activity long before it', async () => {
        const reads = new PendingScriptReads()
        const earlier = scriptResponse('earlier', 'https://cdn.example.com/app.js')
        reads.track(scriptResponseHandler(earlier, []), earlier, 'loader-pay', 3)
        await sleep(300)
        const settling = reads.settle(800, REASONS, { quietMs: 200 })
        expect(await settledAfter(settling, 100)).toBe(false)
        reads.trackRequest(scriptRequest('https://cdn.example.com/first-link.js'), 12, () => 'loader-pay')
        await settling
        expect(reads.unansweredRequests().map((listed) => listed.url)).toEqual(['https://cdn.example.com/first-link.js'])
      })

      // Each way a tracked request or read ends restarts the window: the next
      // link is requested only after the previous one settled.
      it('restarts the window when a read settles, however long it took', async () => {
        const reads = new PendingScriptReads()
        const slow = { ...scriptResponse('slow', 'https://cdn.example.com/loader.js'), text: () => sleep(300).then(() => 'slow') } as unknown as HTTPResponse
        reads.track(scriptResponseHandler(slow, []), slow, 'loader-pay', 12)
        const settling = reads.settle(800, REASONS, { quietMs: 200 })
        expect(await settledAfter(settling, 400)).toBe(false)
        reads.trackRequest(scriptRequest('https://cdn.example.com/module-1.js'), 12, () => 'loader-pay')
        await settling
        expect(reads.unansweredRequests().map((listed) => listed.url)).toEqual(['https://cdn.example.com/module-1.js'])
      })

      it('restarts the window when a request fails', async () => {
        const reads = new PendingScriptReads()
        const failing = scriptRequest('https://cdn.example.com/failing.js')
        reads.trackRequest(failing, 12, () => 'loader-pay')
        const settling = reads.settle(800, REASONS, { quietMs: 200 })
        await sleep(300)
        reads.requestSettled(failing)
        expect(await settledAfter(settling, 100)).toBe(false)
        reads.trackRequest(scriptRequest('https://cdn.example.com/retry.js'), 12, () => 'loader-pay')
        await settling
        expect(reads.unansweredRequests().map((listed) => listed.url)).toEqual(['https://cdn.example.com/retry.js'])
      })

      it("restarts the window when a request's frame detaches", async () => {
        const reads = new PendingScriptReads()
        const frame = { url: () => 'https://wallet.example/frame' } as unknown as Frame
        reads.trackRequest(scriptRequest('https://cdn.example.com/in-frame.js', 'script', frame), 12, () => 'loader-pay')
        const settling = reads.settle(800, REASONS, { quietMs: 200 })
        await sleep(300)
        reads.frameDetached(frame, 12)
        expect(await settledAfter(settling, 100)).toBe(false)
        reads.trackRequest(scriptRequest('https://cdn.example.com/next.js'), 12, () => 'loader-pay')
        await settling
        expect(
          reads
            .unansweredRequests()
            .map((listed) => listed.url)
            .sort(),
        ).toEqual(['https://cdn.example.com/in-frame.js', 'https://cdn.example.com/next.js'])
      })

      it('lets the deadline cut a quiet wait short', async () => {
        const reads = new PendingScriptReads()
        const started = Date.now()
        expect(await reads.settle(50, REASONS, { quietMs: 5000 })).toEqual([])
        expect(Date.now() - started).toBeLessThan(1000)
      })

      // Without the window the same chain is cut off: the request arrives after
      // settle has already returned. Pins that the window is what waits.
      it('does not wait at all without one', async () => {
        const reads = new PendingScriptReads()
        const response = scriptResponse('first', 'https://cdn.example.com/loader.js')
        reads.track(scriptResponseHandler(response, []), response, 'loader-pay', 12)
        await sleep(10)
        const started = Date.now()
        await reads.settle(5000, REASONS)
        expect(Date.now() - started).toBeLessThan(100)
      })

      it('is still bounded by the deadline, and a request outstanding then is listed as before', async () => {
        const reads = new PendingScriptReads()
        reads.trackRequest(scriptRequest('https://cdn.example.com/never.js'), 12, () => 'loader-pay')
        const started = Date.now()
        expect(await reads.settle(50, REASONS, { quietMs: 5000 })).toEqual([])
        expect(Date.now() - started).toBeLessThan(1000)
        expect(reads.unansweredRequests()).toMatchObject([{ url: 'https://cdn.example.com/never.js', reason: UNANSWERED }])
      })
    })

    // The initiator is read from the request itself, so the chain can name
    // who asked for a script that never came — through the same shim-frame
    // removal as an answered request.
    it("records an unanswered request's initiator evidence with the attribution shim's own frame taken off", async () => {
      const SHIM = 'pci-attribution-0b6e1c2a.js'
      const request = (frames: { url: string }[]): HTTPRequest => ({ ...scriptRequest(`https://cdn.example.com/never-${frames.length}.js`), initiator: () => ({ type: 'script', stack: { callFrames: frames } }) }) as unknown as HTTPRequest
      const reads = new PendingScriptReads({ shimSourceUrl: SHIM })
      reads.trackRequest(request([{ url: SHIM }, { url: 'https://js.vendor.example/loader.js' }]), 4, () => 'loader-confirm')
      reads.trackRequest(request([{ url: SHIM }, { url: '' }, { url: 'https://js.vendor.example/loader.js' }]), 4, () => 'loader-confirm')
      await reads.settle(10, REASONS)
      expect(reads.unansweredRequests().map((listed) => listed.initiatorEvidence)).toEqual([
        { type: 'stack', topFrameUrl: 'https://js.vendor.example/loader.js' },
        { type: 'stack', topFrameUrl: '' },
      ])
    })

    // A request issued by the last step has no read to wait for yet; without
    // this its response would land while the context was closing, after the
    // run had been summarised.
    it('waits for a script request whose response has not arrived, then lists it as unanswered rather than unread', async () => {
      const reads = new PendingScriptReads()
      reads.trackRequest(scriptRequest(), 4, () => 'loader-confirm')
      expect(await reads.settle(50, REASONS)).toEqual([])
      expect(reads.unansweredRequests()).toEqual([{ url: 'https://cdn.example.com/late.js?sig=abc', resourceType: 'script', reason: UNANSWERED, step: 4, document: 'loader-confirm' }])
    })

    it('stops waiting for a request once it fails, and never lists it', async () => {
      const reads = new PendingScriptReads()
      const request = scriptRequest()
      reads.trackRequest(request, 4, () => undefined)
      const settling = reads.settle(5000, REASONS)
      reads.requestSettled(request)
      expect(await settling).toEqual([])
      expect(reads.unansweredRequests()).toEqual([])
    })

    // Chrome cancels what is still in flight when the context closes; that
    // failure does not mean the request was ever answered.
    it('keeps a request reported unanswered on the list when it fails afterwards', async () => {
      const reads = new PendingScriptReads()
      const request = scriptRequest()
      reads.trackRequest(request, 4, () => undefined)
      await reads.settle(10, REASONS)
      reads.requestSettled(request)
      expect(reads.unansweredRequests()).toHaveLength(1)
    })

    it('hands a request over to its read when the response arrives, and returns it once — as unread — if that read is still pending at the deadline', async () => {
      const reads = new PendingScriptReads()
      const request = scriptRequest('https://cdn.example.com/app.js')
      reads.trackRequest(request, 4, () => undefined)
      const response = neverReadResponse(request, 'https://cdn.example.com/app.js')
      reads.track(scriptResponseHandler(response, []), response, 'loader-confirm', 4)
      expect(await reads.settle(50, REASONS)).toEqual([{ url: 'https://cdn.example.com/app.js', resourceType: 'script', status: 200, reason: READING, step: 4, document: 'loader-confirm' }])
      expect(reads.unansweredRequests()).toEqual([])
    })

    describe('a response that lands after the request was reported unanswered', () => {
      // The fail-secure half of the disposition: the script arrived and was
      // never compared, so it ends unread — recorded by the sealed handler.
      it('moves to unread once its read settles after the seal', async () => {
        const consoleError = jest.spyOn(console, 'error').mockImplementation()
        const reads = new PendingScriptReads()
        const request = scriptRequest('https://cdn.example.com/late.js')
        reads.trackRequest(request, 6, () => 'loader-confirm')
        await reads.settle(10, REASONS)
        expect(reads.unansweredRequests()).toHaveLength(1)

        const unread: UnreadScriptResponse[] = []
        const detectedScripts: ScriptInfo[] = []
        const response = { ...scriptResponse('body', 'https://cdn.example.com/late.js'), request: () => request } as unknown as HTTPResponse
        reads.track(scriptResponseHandler(response, detectedScripts, 'loader-confirm', { unread, step: 6, sealed: () => true }), response, 'loader-confirm', 6)
        expect(await reads.settle(1000, REASONS)).toEqual([])

        expect(reads.unansweredRequests()).toEqual([])
        expect(detectedScripts).toEqual([])
        expect(unread).toEqual([{ url: 'https://cdn.example.com/late.js', resourceType: 'script', status: 200, reason: SCRIPT_READ_LATE_REASON, document: 'loader-confirm', step: 6 }])
        consoleError.mockRestore()
      })

      // Puppeteer never rejects a body read whose session disconnected, so a
      // read can hang forever. It must not drop off the unanswered list and
      // then vanish: until it settles it is a pending read, returned as
      // unread by the close-grace settle, and only that.
      it('is returned as unread by the next settle when its read never settles, and is no longer listed as unanswered', async () => {
        const reads = new PendingScriptReads()
        const request = scriptRequest('https://cdn.example.com/late.js')
        reads.trackRequest(request, 6, () => 'loader-confirm')
        await reads.settle(10, REASONS)
        const response = neverReadResponse(request)
        reads.track(scriptResponseHandler(response, [], 'loader-confirm', { unread: [], step: 6, sealed: () => true }), response, 'loader-confirm', 6)

        expect(reads.unansweredRequests()).toEqual([])
        expect(await reads.settle(10, { reading: 'still being read when the context closed', unanswered: UNANSWERED })).toEqual([
          { url: 'https://cdn.example.com/late.js', resourceType: 'script', status: 200, reason: 'still being read when the context closed', step: 6, document: 'loader-confirm' },
        ])
      })

      // A 404 or 502 is not a script that runs, and the handler records
      // nothing for it — so the request must stay on a list somewhere.
      it('stays listed, with the late answer in its reason, when that response is not a script that runs', async () => {
        const reads = new PendingScriptReads()
        const request = scriptRequest('https://cdn.example.com/late.js')
        reads.trackRequest(request, 6, () => 'loader-confirm')
        await reads.settle(10, REASONS)
        const notFound = { request: () => request, ok: () => false, status: () => 404, url: () => 'https://cdn.example.com/late.js' } as unknown as HTTPResponse
        reads.track(Promise.resolve(), notFound, 'loader-confirm', 6)

        expect(reads.unansweredRequests()).toEqual([{ url: 'https://cdn.example.com/late.js', resourceType: 'script', reason: `${UNANSWERED}; answered only afterwards, with HTTP 404`, step: 6, document: 'loader-confirm' }])
      })

      // The finished body under that request id is the error page's: a 404
      // never ran, so it must not become "no response was surfaced".
      it('stays listed with its status, and is never turned into an unread script, when its error page body then finishes', async () => {
        const reads = new PendingScriptReads()
        const request = scriptRequest('https://cdn.example.com/late.js', 'script', null, 'R-404')
        reads.trackRequest(request, 6, () => undefined)
        await reads.settle(10, REASONS)
        reads.track(Promise.resolve(), { request: () => request, ok: () => false, status: () => 502, url: () => 'https://cdn.example.com/late.js' } as unknown as HTTPResponse, undefined, 6)
        reads.bodyFinished('R-404')

        expect(await reads.settle(10, REASONS)).toEqual([])
        expect(reads.unansweredRequests()).toEqual([expect.objectContaining({ reason: `${UNANSWERED}; answered only afterwards, with HTTP 502` })])
      })

      // A redirect hop and its target share one DevTools request id, so the
      // target's finished body must not turn the hop into a second record.
      it('drops a redirect hop answered after the deadline, leaving exactly one record — for the script it redirected to', async () => {
        const consoleError = jest.spyOn(console, 'error').mockImplementation()
        const reads = new PendingScriptReads()
        const hop = scriptRequest('https://cdn.example.com/a.js', 'script', null, 'R-302')
        reads.trackRequest(hop, 6, () => 'loader-confirm')
        await reads.settle(10, REASONS)

        reads.track(Promise.resolve(), { request: () => hop, ok: () => false, status: () => 302, url: () => 'https://cdn.example.com/a.js' } as unknown as HTTPResponse, 'loader-confirm', 6)
        const target = scriptRequest('https://cdn.example.com/b.js', 'script', null, 'R-302')
        reads.trackRequest(target, 6, () => 'loader-confirm')
        const unread: UnreadScriptResponse[] = []
        const response = { ...scriptResponse('body', 'https://cdn.example.com/b.js'), request: () => target } as unknown as HTTPResponse
        reads.track(scriptResponseHandler(response, [], 'loader-confirm', { unread, step: 6, sealed: () => true }), response, 'loader-confirm', 6)
        reads.bodyFinished('R-302')

        expect(await reads.settle(1000, REASONS)).toEqual([])
        expect(reads.unansweredRequests()).toEqual([])
        expect(unread).toEqual([expect.objectContaining({ url: 'https://cdn.example.com/b.js', status: 200, reason: SCRIPT_READ_LATE_REASON })])
        consoleError.mockRestore()
      })
    })

    // Puppeteer emits requestfinished even when no response event was ever
    // surfaced (crbug.com/883475): the body was delivered, the script may
    // have run, and nothing read it.
    describe('a request that finishes with no response surfaced', () => {
      it('is returned as unread before the deadline', () => {
        const reads = new PendingScriptReads()
        const request = scriptRequest('https://cdn.example.com/pay.js')
        reads.trackRequest(request, 3, () => 'loader-checkout')
        expect(reads.requestFinished(request, 9, () => undefined)).toEqual({ url: 'https://cdn.example.com/pay.js', resourceType: 'script', status: 0, reason: SCRIPT_BODY_WITHOUT_RESPONSE_REASON, step: 3, document: 'loader-checkout' })
      })

      it('is returned as unread, and taken off the unanswered list, after the deadline', async () => {
        const reads = new PendingScriptReads()
        const request = scriptRequest('https://cdn.example.com/pay.js')
        reads.trackRequest(request, 3, () => 'loader-checkout')
        await reads.settle(10, REASONS)
        expect(reads.requestFinished(request, 9, () => undefined)).toMatchObject({ reason: SCRIPT_BODY_WITHOUT_RESPONSE_REASON, step: 3, document: 'loader-checkout' })
        expect(reads.unansweredRequests()).toEqual([])
      })

      it('is not returned when its response was surfaced, or when it is not a script', () => {
        const reads = new PendingScriptReads()
        const answered = scriptRequest('https://cdn.example.com/pay.js', 'script', null, 'r1', scriptResponse('body'))
        reads.trackRequest(answered, 3, () => undefined)
        expect(reads.requestFinished(answered, 3, () => undefined)).toBeUndefined()
        expect(reads.requestFinished(scriptRequest('https://cdn.example.com/a.css', 'stylesheet'), 3, () => undefined)).toBeUndefined()
      })
    })

    // Chrome's own Network.loadingFinished, seen on the monitor's sessions
    // independent of Puppeteer's event queueing: a request whose body is known
    // to have finished may have run, so it is never merely unanswered.
    describe('a request whose body Chrome reported finished', () => {
      it('is returned as unread at the deadline instead of being listed as unanswered', async () => {
        const reads = new PendingScriptReads()
        const request = scriptRequest('https://cdn.example.com/pay.js', 'script', null, 'R-7')
        reads.trackRequest(request, 5, () => 'loader-checkout')
        reads.bodyFinished('R-7')
        expect(await reads.settle(10, REASONS)).toEqual([{ url: 'https://cdn.example.com/pay.js', resourceType: 'script', status: 0, reason: SCRIPT_BODY_WITHOUT_RESPONSE_REASON, step: 5, document: 'loader-checkout' }])
        expect(reads.unansweredRequests()).toEqual([])
      })

      it('is moved from unanswered to unread by a later settle when the finish is reported after the deadline', async () => {
        const reads = new PendingScriptReads()
        const request = scriptRequest('https://cdn.example.com/pay.js', 'script', null, 'R-8')
        reads.trackRequest(request, 5, () => 'loader-checkout')
        await reads.settle(10, REASONS)
        reads.bodyFinished('R-8')
        expect(await reads.settle(10, REASONS)).toMatchObject([{ reason: SCRIPT_BODY_WITHOUT_RESPONSE_REASON, step: 5, document: 'loader-checkout' }])
        expect(reads.unansweredRequests()).toEqual([])
      })

      it("applies to a detached frame's request too", async () => {
        const frame = {} as Frame
        const reads = new PendingScriptReads()
        reads.trackRequest(scriptRequest('https://provider.example.test/challenge.js', 'script', frame, 'R-9'), 5, () => undefined)
        reads.frameDetached(frame)
        reads.bodyFinished('R-9')
        expect(await reads.settle(10, REASONS)).toMatchObject([{ reason: SCRIPT_BODY_WITHOUT_RESPONSE_REASON }])
        expect(reads.unansweredRequests()).toEqual([])
      })
    })

    describe('when the frame that issued a request is detached', () => {
      const frame = {} as Frame
      const otherFrame = {} as Frame

      // Puppeteer does not always report a torn-down frame's requests as
      // finished or failed, so waiting for them would spend the whole deadline.
      it('stops waiting for its requests at once, and lists those that neither finished nor failed as unanswered', async () => {
        const reads = new PendingScriptReads()
        reads.trackRequest(scriptRequest('https://provider.example.test/challenge.js', 'script', frame), 5, () => 'loader-checkout')
        const started = Date.now()
        const settling = reads.settle(5000, REASONS)
        reads.frameDetached(frame)
        expect(await settling).toEqual([])
        expect(Date.now() - started).toBeLessThan(1000)
        expect(reads.unansweredRequests()).toEqual([{ url: 'https://provider.example.test/challenge.js', resourceType: 'script', reason: SCRIPT_REQUEST_FRAME_DETACHED_REASON, step: 5, document: 'loader-checkout' }])
      })

      // What Chrome usually does: abort them, which Puppeteer reports.
      it('does not list a detached request that then failed', async () => {
        const reads = new PendingScriptReads()
        const request = scriptRequest('https://provider.example.test/challenge.js', 'script', frame)
        reads.trackRequest(request, 5, () => undefined)
        reads.frameDetached(frame)
        reads.requestSettled(request)
        await reads.settle(10, REASONS)
        expect(reads.unansweredRequests()).toEqual([])
      })

      it("keeps waiting for other frames' requests", async () => {
        const reads = new PendingScriptReads()
        reads.trackRequest(scriptRequest('https://provider.example.test/challenge.js', 'script', frame), 5, () => undefined)
        reads.trackRequest(scriptRequest('https://cdn.example.com/pay.js', 'script', otherFrame), 5, () => undefined)
        reads.frameDetached(frame)
        await reads.settle(20, REASONS)
        expect(reads.unansweredRequests().map((request) => request.reason)).toEqual([UNANSWERED, SCRIPT_REQUEST_FRAME_DETACHED_REASON])
      })

      // When the frame went away, relative to the step that issued the
      // request, is what tells a vendor frame replacing itself from a detach
      // that coincided with one of the workflow's own actions.
      describe('when the detach happened, and which frame', () => {
        const urlFrame = (url: string) => {
          const mutable = { url: () => url, navigate: (next: string) => (url = next) }
          return mutable as unknown as Frame & { navigate: (next: string) => void }
        }

        it('records the step running as the frame went away and its URL, not the step the request was issued in', async () => {
          const challenge = urlFrame('https://challenge.example.test/widget?session=secret')
          const reads = new PendingScriptReads()
          reads.trackRequest(scriptRequest('https://challenge.example.test/api.js', 'script', challenge), 2, () => 'loader-checkout')
          reads.frameDetached(challenge, 4)
          challenge.navigate('https://elsewhere.example.test/later')
          await reads.settle(10, REASONS)
          expect(reads.unansweredRequests()).toEqual([
            {
              url: 'https://challenge.example.test/api.js',
              resourceType: 'script',
              reason: SCRIPT_REQUEST_FRAME_DETACHED_REASON,
              step: 2,
              document: 'loader-checkout',
              detachedAtStep: 4,
              detachedFrameUrl: 'https://challenge.example.test/widget?session=secret',
            },
          ])
        })

        // Unredacted here like the request URL; every surface that shows it
        // redacts it (toUnansweredRequestRecords).
        it('records neither when the step is not known', async () => {
          const challenge = urlFrame('https://challenge.example.test/widget')
          const reads = new PendingScriptReads()
          reads.trackRequest(scriptRequest('https://challenge.example.test/api.js', 'script', challenge), 2, () => undefined)
          reads.frameDetached(challenge)
          await reads.settle(10, REASONS)
          const [listed] = reads.unansweredRequests()
          expect(listed).not.toHaveProperty('detachedAtStep')
          expect(listed).not.toHaveProperty('detachedFrameUrl')
        })

        it('records the step alone when the frame has no URL', async () => {
          const blank = urlFrame('')
          const reads = new PendingScriptReads()
          reads.trackRequest(scriptRequest('https://challenge.example.test/api.js', 'script', blank), 2, () => undefined)
          reads.frameDetached(blank, 3)
          await reads.settle(10, REASONS)
          const [listed] = reads.unansweredRequests()
          expect(listed).toMatchObject({ step: 2, detachedAtStep: 3 })
          expect(listed).not.toHaveProperty('detachedFrameUrl')
        })

        // Closing the context detaches every frame: a request cut off that
        // way reads the same as one whose frame the page removed.
        it('records the step the context closed in for a request still outstanding at the close settle', async () => {
          const card = urlFrame('https://pay.example.test/card')
          const reads = new PendingScriptReads()
          reads.trackRequest(scriptRequest('https://pay.example.test/late.js', 'script', card), 5, () => undefined)
          await reads.settle(10, { reading: READING, unanswered: 'no response had arrived when the browser context closed' }, { closedAtStep: 6 })
          expect(reads.unansweredRequests()).toEqual([expect.objectContaining({ step: 5, detachedAtStep: 6, detachedFrameUrl: 'https://pay.example.test/card' })])
        })

        it('records no detach for a request merely still outstanding at the deadline', async () => {
          const card = urlFrame('https://pay.example.test/card')
          const reads = new PendingScriptReads()
          reads.trackRequest(scriptRequest('https://pay.example.test/late.js', 'script', card), 5, () => undefined)
          await reads.settle(10, REASONS)
          const [listed] = reads.unansweredRequests()
          expect(listed).toMatchObject({ reason: UNANSWERED, step: 5 })
          expect(listed).not.toHaveProperty('detachedAtStep')
        })

        it('does not attribute an earlier detach at an unknown step to the close', async () => {
          const card = urlFrame('https://pay.example.test/card')
          const reads = new PendingScriptReads()
          reads.trackRequest(scriptRequest('https://pay.example.test/late.js', 'script', card), 2, () => undefined)
          reads.frameDetached(card)
          await reads.settle(10, REASONS, { closedAtStep: 6 })
          const [listed] = reads.unansweredRequests()
          expect(listed).toMatchObject({ reason: SCRIPT_REQUEST_FRAME_DETACHED_REASON, step: 2 })
          expect(listed).not.toHaveProperty('detachedAtStep')
        })

        // Its reason already says it outlived the workflow; the last step on
        // it would read as a detach during that step's action.
        it('stamps nothing on a request already listed at the deadline when its frame later goes with the context', async () => {
          const card = urlFrame('https://pay.example.test/card')
          const reads = new PendingScriptReads()
          reads.trackRequest(scriptRequest('https://pay.example.test/late.js', 'script', card), 5, () => undefined)
          await reads.settle(10, REASONS)
          reads.frameDetached(card, 5)
          await reads.settle(10, REASONS, { closedAtStep: 5 })
          const [listed] = reads.unansweredRequests()
          expect(listed).toMatchObject({ reason: UNANSWERED, step: 5 })
          expect(listed).not.toHaveProperty('detachedAtStep')
        })

        // The detach already said when the frame went away; the close that
        // follows must not overwrite it with the last step.
        it('keeps the detach step over the step the context closed in', async () => {
          const card = urlFrame('https://pay.example.test/card')
          const reads = new PendingScriptReads()
          reads.trackRequest(scriptRequest('https://pay.example.test/late.js', 'script', card), 2, () => undefined)
          reads.frameDetached(card, 3)
          await reads.settle(10, REASONS, { closedAtStep: 6 })
          expect(reads.unansweredRequests()).toEqual([expect.objectContaining({ step: 2, detachedAtStep: 3 })])
        })
      })

      // Not waited for is not forgotten: a response that lands before the
      // seal is read like any other.
      it('still reads a response that arrives for it after all, and no longer lists it', async () => {
        const reads = new PendingScriptReads()
        const request = scriptRequest('https://provider.example.test/challenge.js', 'script', frame)
        reads.trackRequest(request, 5, () => undefined)
        reads.frameDetached(frame)
        const detectedScripts: ScriptInfo[] = []
        const response = { ...scriptResponse('body', 'https://provider.example.test/challenge.js'), request: () => request } as unknown as HTTPResponse
        reads.track(scriptResponseHandler(response, detectedScripts, undefined, { unread: [], step: 5, sealed: () => false }), response, undefined, 5)
        expect(await reads.settle(1000, REASONS)).toEqual([])
        expect(detectedScripts).toHaveLength(1)
        expect(reads.unansweredRequests()).toEqual([])
      })
    })

    it('ignores requests that are not scripts', async () => {
      const reads = new PendingScriptReads()
      reads.trackRequest(scriptRequest('https://api.example.com/session', 'xhr'), 4, () => undefined)
      expect(await reads.settle(50, REASONS)).toEqual([])
      expect(reads.unansweredRequests()).toEqual([])
    })

    it('ignores responses the handler does not read', async () => {
      const reads = new PendingScriptReads()
      const stylesheet = { request: () => ({ resourceType: () => 'stylesheet' }), ok: () => true } as unknown as HTTPResponse
      reads.track(new Promise<void>(() => undefined), stylesheet, undefined, 1)
      expect(await reads.settle(10, REASONS)).toEqual([])
    })
  })

  describe('recordUnreadScript', () => {
    // A body-finished-without-response record carries no status; the same
    // script surfacing later with its real status is the same gap.
    it('treats a status-0 record and the same script with its real status as one', () => {
      const unread: UnreadScriptResponse[] = []
      recordUnreadScript(unread, { url: 'https://cdn.example.com/pay.js', resourceType: 'script', status: 0, reason: SCRIPT_BODY_WITHOUT_RESPONSE_REASON, step: 3, document: 'L' })
      recordUnreadScript(unread, { url: 'https://cdn.example.com/pay.js', resourceType: 'script', status: 200, reason: SCRIPT_READ_LATE_REASON, step: 3, document: 'L' })
      expect(unread).toHaveLength(1)
    })
  })

  it('retains different script bodies served from the same URL', async () => {
    const detectedScripts: ScriptInfo[] = []

    await scriptResponseHandler(scriptResponse('first version'), detectedScripts)
    await scriptResponseHandler(scriptResponse('second version'), detectedScripts)

    expect(detectedScripts).toHaveLength(2)
    expect(new Set(detectedScripts.map(({ hash }) => hash.value)).size).toBe(2)
  })

  it('deduplicates repeated responses with the same URL and body', async () => {
    const detectedScripts: ScriptInfo[] = []

    await scriptResponseHandler(scriptResponse('same version'), detectedScripts)
    await scriptResponseHandler(scriptResponse('same version'), detectedScripts)

    expect(detectedScripts).toHaveLength(1)
  })

  // The same SDK on an earlier page and again on the payment page: deduping on
  // (url, hash) alone would keep only the earlier copy, and payment scoping
  // would then drop the payment page's SDK along with it.
  it('keeps one copy per document of the same script, tagged with its document', async () => {
    const detectedScripts: ScriptInfo[] = []

    await scriptResponseHandler(scriptResponse('sdk'), detectedScripts, 'loader-upgrades')
    await scriptResponseHandler(scriptResponse('sdk'), detectedScripts, 'loader-checkout')
    await scriptResponseHandler(scriptResponse('sdk'), detectedScripts, 'loader-checkout')

    expect(detectedScripts.map((script) => script.document)).toEqual(['loader-upgrades', 'loader-checkout'])
  })

  it('leaves an unattributed script without a document', async () => {
    const detectedScripts: ScriptInfo[] = []
    await scriptResponseHandler(scriptResponse('sdk'), detectedScripts)
    expect(detectedScripts[0]).not.toHaveProperty('document')
  })

  it('retains the same script body when it is served from different URLs', async () => {
    const detectedScripts: ScriptInfo[] = []

    await scriptResponseHandler(scriptResponse('shared version', 'https://cdn.example.com/first.js'), detectedScripts)
    await scriptResponseHandler(scriptResponse('shared version', 'https://cdn.example.com/second.js'), detectedScripts)

    expect(detectedScripts).toHaveLength(2)
  })

  describe('the frame a script was loaded into (browser evidence for binding document hops)', () => {
    const frameOf = (script: ScriptInfo | undefined) => (script?.source.type === 'external' ? script.source.frameUrl : 'not external')
    const VENDOR_FRAME = 'https://pay.vendor.example/frame?session=1'

    it('records the frame that issued the request', async () => {
      const detectedScripts: ScriptInfo[] = []
      await scriptResponseHandler(scriptResponse('body', 'https://cdn.vendor.example/c.js', undefined, VENDOR_FRAME), detectedScripts)
      expect(frameOf(detectedScripts[0])).toBe(VENDOR_FRAME)
    })

    it('records none for a request without a frame (a worker)', async () => {
      const detectedScripts: ScriptInfo[] = []
      await scriptResponseHandler(scriptResponse('body', 'https://cdn.vendor.example/c.js'), detectedScripts)
      expect(detectedScripts[0]!.source).not.toHaveProperty('frameUrl')
    })

    it('keeps the frame when another copy comes from the same origin', async () => {
      const detectedScripts: ScriptInfo[] = []
      await scriptResponseHandler(scriptResponse('body', 'https://cdn.vendor.example/c.js', undefined, VENDOR_FRAME), detectedScripts)
      await scriptResponseHandler(scriptResponse('body', 'https://cdn.vendor.example/c.js', undefined, 'https://pay.vendor.example/frame/step-2'), detectedScripts)
      expect(detectedScripts).toHaveLength(1)
      expect(frameOf(detectedScripts[0])).toBe(VENDOR_FRAME)
    })

    // The page loading the very script the vendor's frame loaded must not ride
    // on the frame copy's binding: the kept copy then has no single frame.
    it.each([
      ['another origin', 'https://shop.example.com/checkout'],
      ['no frame', undefined],
    ])('drops the frame when another copy comes from %s', async (_label, otherFrame) => {
      const detectedScripts: ScriptInfo[] = []
      await scriptResponseHandler(scriptResponse('body', 'https://cdn.vendor.example/c.js', undefined, VENDOR_FRAME), detectedScripts)
      await scriptResponseHandler(scriptResponse('body', 'https://cdn.vendor.example/c.js', undefined, otherFrame), detectedScripts)
      await scriptResponseHandler(scriptResponse('body', 'https://cdn.vendor.example/c.js', undefined, VENDOR_FRAME), detectedScripts)
      expect(detectedScripts).toHaveLength(1)
      expect(detectedScripts[0]!.source).not.toHaveProperty('frameUrl')
    })

    // A frame navigated (by itself or its parent) between request and
    // response: the URL it had when the request left must still hold.
    it.each([
      ['the frame still on the origin the request left from', VENDOR_FRAME, VENDOR_FRAME],
      ['a frame that moved within its origin', 'https://pay.vendor.example/frame/step-1', VENDOR_FRAME],
    ])('binds %s', async (_label, issued, current) => {
      const detectedScripts: ScriptInfo[] = []
      await scriptResponseHandler(scriptResponse('body', 'https://cdn.vendor.example/c.js', undefined, current), detectedScripts, undefined, undefined, undefined, () => issued)
      // The URL the frame had when the request left.
      expect(frameOf(detectedScripts[0])).toBe(issued)
    })

    it.each([
      ['a frame the page navigated to the vendor after sending the request', 'https://shop.example.com/blank', VENDOR_FRAME],
      ['a request whose sending was never recorded', undefined, VENDOR_FRAME],
      ['a frame that left the vendor', VENDOR_FRAME, 'https://shop.example.com/'],
    ])('binds nothing for %s', async (_label, issued, current) => {
      const detectedScripts: ScriptInfo[] = []
      await scriptResponseHandler(scriptResponse('body', 'https://cdn.vendor.example/c.js', undefined, current), detectedScripts, undefined, undefined, undefined, () => issued)
      expect(detectedScripts[0]!.source).not.toHaveProperty('frameUrl')
    })

    it('never adopts a frame for a copy first captured without one', async () => {
      const detectedScripts: ScriptInfo[] = []
      await scriptResponseHandler(scriptResponse('body', 'https://cdn.vendor.example/c.js'), detectedScripts)
      await scriptResponseHandler(scriptResponse('body', 'https://cdn.vendor.example/c.js', undefined, VENDOR_FRAME), detectedScripts)
      expect(detectedScripts[0]!.source).not.toHaveProperty('frameUrl')
    })

    // Diagnostics for the auditor report: a missing frameUrl must be
    // explainable after the fact, so both readings are kept as they were.
    describe('the readings behind it (frameReadings)', () => {
      const readingsOf = (script: ScriptInfo | undefined) => (script?.source.type === 'external' ? script.source.frameReadings : 'not external')

      it('keeps both readings and whether the request-time one was tracked', async () => {
        const detectedScripts: ScriptInfo[] = []
        await scriptResponseHandler(scriptResponse('body', 'https://cdn.vendor.example/c.js', undefined, VENDOR_FRAME), detectedScripts, undefined, undefined, undefined, () => 'about:blank')
        expect(frameOf(detectedScripts[0])).toBeUndefined()
        expect(readingsOf(detectedScripts[0])).toEqual({ issuedTracked: true, issued: 'about:blank', responded: VENDOR_FRAME })
      })

      it('says a request-time reading was tracked but missing, rather than omitting the fact', async () => {
        const detectedScripts: ScriptInfo[] = []
        await scriptResponseHandler(scriptResponse('body', 'https://cdn.vendor.example/c.js', undefined, VENDOR_FRAME), detectedScripts, undefined, undefined, undefined, () => undefined)
        expect(readingsOf(detectedScripts[0])).toEqual({ issuedTracked: true, responded: VENDOR_FRAME })
      })

      it('records that request-time readings were not tracked at all', async () => {
        const detectedScripts: ScriptInfo[] = []
        await scriptResponseHandler(scriptResponse('body', 'https://cdn.vendor.example/c.js'), detectedScripts)
        expect(readingsOf(detectedScripts[0])).toEqual({ issuedTracked: false })
      })

      it.each([
        ['a framed copy then an unframed one', VENDOR_FRAME, undefined],
        ['an unframed copy then a framed one', undefined, VENDOR_FRAME],
        ['copies from frames on two origins', VENDOR_FRAME, 'https://shop.example.com/checkout'],
      ])('flags copies that disagree: %s', async (_label, first, second) => {
        const detectedScripts: ScriptInfo[] = []
        await scriptResponseHandler(scriptResponse('body', 'https://cdn.vendor.example/c.js', undefined, first), detectedScripts)
        await scriptResponseHandler(scriptResponse('body', 'https://cdn.vendor.example/c.js', undefined, second), detectedScripts)
        expect(detectedScripts).toHaveLength(1)
        expect(frameOf(detectedScripts[0])).toBeUndefined()
        expect(readingsOf(detectedScripts[0])).toMatchObject({ copiesDisagree: true })
      })

      // The first copy lost its frame to the request-time race; a later copy
      // from the same vendor frame binds. The kept copy's own readings must
      // survive, so the report can name the race rather than the copies.
      it('keeps a raced copy’s own readings when a bound copy follows it', async () => {
        const detectedScripts: ScriptInfo[] = []
        await scriptResponseHandler(scriptResponse('body', 'https://cdn.vendor.example/c.js', undefined, VENDOR_FRAME), detectedScripts, undefined, undefined, undefined, () => 'about:blank')
        await scriptResponseHandler(scriptResponse('body', 'https://cdn.vendor.example/c.js', undefined, VENDOR_FRAME), detectedScripts, undefined, undefined, undefined, () => VENDOR_FRAME)
        expect(detectedScripts).toHaveLength(1)
        expect(frameOf(detectedScripts[0])).toBeUndefined()
        expect(readingsOf(detectedScripts[0])).toEqual({ issuedTracked: true, issued: 'about:blank', responded: VENDOR_FRAME, copiesDisagree: true })
      })

      it.each([
        ['both copies have no frame', undefined, undefined],
        ['both copies come from one origin', VENDOR_FRAME, 'https://pay.vendor.example/frame/step-2'],
      ])('does not flag copies when %s', async (_label, first, second) => {
        const detectedScripts: ScriptInfo[] = []
        await scriptResponseHandler(scriptResponse('body', 'https://cdn.vendor.example/c.js', undefined, first), detectedScripts)
        await scriptResponseHandler(scriptResponse('body', 'https://cdn.vendor.example/c.js', undefined, second), detectedScripts)
        expect(readingsOf(detectedScripts[0])).not.toHaveProperty('copiesDisagree')
      })
    })
  })

  describe('initiator attribution (CDP request initiator → Matchable.initiator)', () => {
    const sourceOf = (scripts: ScriptInfo[]) => scripts[0]!.source as { type: 'external'; initiator?: string }

    it('attributes a script-issued request to the top call frame (the immediate inserter)', async () => {
      const detectedScripts: ScriptInfo[] = []
      const initiator: MockInitiator = { type: 'script', stack: { callFrames: [{ url: 'https://pay.example.com/assets/main-abc1.js' }, { url: 'https://pay.example.com/assets/vendor.js' }] } }

      await scriptResponseHandler(scriptResponse('body', 'https://cdn.example.net/sdk.js', initiator), detectedScripts)

      expect(sourceOf(detectedScripts).initiator).toBe('https://pay.example.com/assets/main-abc1.js')
    })

    it('attributes a parser-inserted tag to the initiator (document) URL', async () => {
      const detectedScripts: ScriptInfo[] = []
      const initiator: MockInitiator = { type: 'parser', url: 'https://pay.example.com/checkout' }

      await scriptResponseHandler(scriptResponse('body', 'https://cdn.example.net/sdk.js', initiator), detectedScripts)

      expect(sourceOf(detectedScripts).initiator).toBe('https://pay.example.com/checkout')
    })

    it('falls back to the requesting frame URL when the stack is anonymous (eval), mirroring the RUM location.href fallback', async () => {
      const detectedScripts: ScriptInfo[] = []
      const initiator: MockInitiator = { type: 'script', stack: { callFrames: [{ url: '' }] } }

      await scriptResponseHandler(scriptResponse('body', 'https://cdn.example.net/sdk.js', initiator, 'https://pay.example.com/menu'), detectedScripts)

      expect(sourceOf(detectedScripts).initiator).toBe('https://pay.example.com/menu')
    })

    it('leaves initiator undefined when attribution genuinely fails (matchers then fail secure)', async () => {
      const detectedScripts: ScriptInfo[] = []

      await scriptResponseHandler(scriptResponse('body', 'https://cdn.example.net/sdk.js', undefined), detectedScripts)

      expect(sourceOf(detectedScripts).initiator).toBeUndefined()
    })
  })

  describe("the attribution shim's own frame", () => {
    const SHIM = 'pci-attribution-0b6e1c2a.js'
    const sourceOf = (scripts: ScriptInfo[]) => scripts[0]!.source as { type: 'external'; initiator?: string; initiatorEvidence?: unknown }
    const through = async (callFrames: { url?: string }[], shim: string | null = SHIM) => {
      const detectedScripts: ScriptInfo[] = []
      await scriptResponseHandler(scriptResponse('body', 'https://cdn.example.net/sdk.js', { type: 'script', stack: { callFrames } }, 'https://pay.example.com/menu'), detectedScripts, undefined, undefined, shim ?? undefined)
      return sourceOf(detectedScripts)
    }

    // Seen in real Chrome: every DOM-inserted script's top frame was the
    // shim's appendChild wrapper, and the initiator fell back to the page.
    it('is taken off the top, so the script that called appendChild is the initiator', async () => {
      const source = await through([{ url: SHIM }, { url: 'https://js.vendor.example/loader.js' }])
      expect(source.initiator).toBe('https://js.vendor.example/loader.js')
      expect(source.initiatorEvidence).toEqual({ type: 'stack', topFrameUrl: 'https://js.vendor.example/loader.js' })
    })

    it('leaves an anonymous caller (a dynamically inserted inline script) anonymous', async () => {
      const source = await through([{ url: SHIM }, { url: '' }, { url: SHIM }, { url: 'https://js.vendor.example/loader.js' }])
      expect(source.initiator).toBe('https://pay.example.com/menu')
      expect(source.initiatorEvidence).toEqual({ type: 'stack', topFrameUrl: '' })
    })

    it('removes one frame only: a second frame claiming the shim name reads as anonymous, never as its caller', async () => {
      const source = await through([{ url: SHIM }, { url: SHIM }, { url: 'https://js.vendor.example/loader.js' }])
      expect(source.initiatorEvidence).toEqual({ type: 'stack', topFrameUrl: '' })
      expect(source.initiator).toBe('https://pay.example.com/menu')
    })

    it('is not skipped when it is not on top', async () => {
      const source = await through([{ url: 'https://evil.example/x.js' }, { url: SHIM }, { url: 'https://js.vendor.example/loader.js' }])
      expect(source.initiator).toBe('https://evil.example/x.js')
    })

    it('is left alone without a shim name', async () => {
      const source = await through([{ url: SHIM }, { url: 'https://js.vendor.example/loader.js' }], null)
      expect(source.initiator).toBe(SHIM)
    })
  })
})
