/**
 * The frame an external script's request was issued from, as the auditor
 * report and its HTML page show it (`observed.frame`, schema 1.10.0).
 *
 * The field exists so a script that a `document`-hop entry did not match can
 * be explained after the fact: a frame not yet navigated when the request
 * left, a frame that changed origin before the response, copies loaded into
 * frames on different origins, or no frame at all.
 */

import { UnknownScriptFound } from '../../types/comparison/unknown-script-found.js'
import { REPORT_SCHEMA_VERSION } from '../../types/report.js'
import type { FrameReadings } from '../../types/script.js'
import { ReportCollector } from './collector.js'
import { escapeHtml } from './html/escape.js'
import { renderReportHtml } from './html/template.js'
import { toReportRow, toReportScriptFrame } from './mapper.js'
import { buildInventory, detectionTarget, makeScript, runContext } from './test-fixtures.js'

const VENDOR_FRAME = 'https://pay.vendor.example/gp/frame?session=secret#card'
const VENDOR_FRAME_REDACTED = 'https://pay.vendor.example/gp/frame'
const timestamp = new Date('2026-01-01T00:00:00.000Z')

const frameOf = (frameUrl: string | undefined, frameReadings: FrameReadings) => toReportScriptFrame({ ...(frameUrl !== undefined ? { frameUrl } : {}), frameReadings })

describe('observed.frame in the auditor report', () => {
  it('was a minor schema bump to 1.10.0, on major 1', () => {
    expect(REPORT_SCHEMA_VERSION).toBe('1.10.0')
  })

  it('names the bound frame, redacted to origin + path, with no reason', () => {
    expect(frameOf(VENDOR_FRAME, { issuedTracked: true, issued: VENDOR_FRAME, responded: VENDOR_FRAME })).toEqual({ bound: VENDOR_FRAME_REDACTED, issuedIn: VENDOR_FRAME_REDACTED, respondedIn: VENDOR_FRAME_REDACTED })
  })

  it.each([
    // The race the field was added to diagnose: Puppeteer's frame still on
    // about:blank when the frame's first script request left.
    ['a frame still on about:blank when the request left', { issuedTracked: true, issued: 'about:blank', responded: VENDOR_FRAME }, 'request_frame_unknown', 'about:blank', VENDOR_FRAME_REDACTED],
    ['no request-time reading recorded', { issuedTracked: true, responded: VENDOR_FRAME }, 'request_frame_unknown', null, VENDOR_FRAME_REDACTED],
    ['no frame at the response', { issuedTracked: true, issued: VENDOR_FRAME }, 'response_frame_unknown', VENDOR_FRAME_REDACTED, null],
    [
      'a frame that changed origin between request and response',
      { issuedTracked: true, issued: 'https://shop.example.com/checkout', responded: VENDOR_FRAME },
      'readings_disagree',
      'https://shop.example.com/checkout',
      VENDOR_FRAME_REDACTED,
    ],
    ['copies from frames on different origins', { issuedTracked: true, issued: VENDOR_FRAME, responded: VENDOR_FRAME, copiesDisagree: true as const }, 'copies_disagree', VENDOR_FRAME_REDACTED, VENDOR_FRAME_REDACTED],
    ['no frame at all (a worker)', { issuedTracked: true }, 'no_frame', null, null],
    ['untracked request-time readings and no frame', { issuedTracked: false }, 'no_frame', null, null],
  ] as const)('explains an unbound script: %s', (_label, readings, unbound, issuedIn, respondedIn) => {
    expect(frameOf(undefined, readings)).toEqual({ bound: null, issuedIn, respondedIn, unbound })
  })

  // A copy that lost its frame to its own race, beside a correctly bound copy
  // from the same vendor (split card fields: one script, several frames):
  // the race is the explanation, not the copies.
  it.each([
    ['its frame was still on about:blank when the request left', { issuedTracked: true, issued: 'about:blank', responded: VENDOR_FRAME, copiesDisagree: true as const }, 'request_frame_unknown'],
    ['its frame changed origin before the response', { issuedTracked: true, issued: 'https://shop.example.com/checkout', responded: VENDOR_FRAME, copiesDisagree: true as const }, 'readings_disagree'],
    ['it had no frame at the response', { issuedTracked: true, issued: VENDOR_FRAME, copiesDisagree: true as const }, 'response_frame_unknown'],
  ] as const)('names the kept copy’s own reason before copies_disagree when %s', (_label, readings, unbound) => {
    expect(frameOf(undefined, readings)?.unbound).toBe(unbound)
  })

  it('reports copies_disagree for a copy with no frame beside a framed copy', () => {
    expect(frameOf(undefined, { issuedTracked: true, copiesDisagree: true })?.unbound).toBe('copies_disagree')
    expect(frameOf(undefined, { issuedTracked: false, copiesDisagree: true })?.unbound).toBe('copies_disagree')
  })

  it.each([
    ['data:', 'data:text/html,<script>secret</script>'],
    // A blob: URL has an origin of its own; it must still show only its scheme.
    ['blob:', 'blob:https://pay.vendor.example/0b6e-secret'],
    ['file:', 'file:///Users/someone/secret.html'],
  ])('shows a non-http frame URL by its scheme only (%s)', (scheme, url) => {
    expect(frameOf(undefined, { issuedTracked: true, issued: url, responded: VENDOR_FRAME })?.issuedIn).toBe(scheme)
  })

  it('is set on external script rows that carry readings, and on nothing else', () => {
    const inventory = buildInventory()
    const external = makeScript({ name: 'https://cdn.vendor.example/c.js', url: 'https://cdn.vendor.example/c.js', frameReadings: { issuedTracked: true, issued: 'about:blank', responded: VENDOR_FRAME } })
    const row = toReportRow(new UnknownScriptFound(detectionTarget, timestamp, external), inventory, 'checkout', null)
    expect(row.observed.frame).toEqual({ bound: null, issuedIn: 'about:blank', respondedIn: VENDOR_FRAME_REDACTED, unbound: 'request_frame_unknown' })
    expect(JSON.stringify(row)).not.toContain('secret')

    expect(toReportRow(new UnknownScriptFound(detectionTarget, timestamp, makeScript()), inventory, 'checkout', null).observed).not.toHaveProperty('frame')
    const inline = makeScript({ name: 'inline_script/id_not_found', url: 'https://shop.example.com/checkout', frameReadings: { issuedTracked: true } })
    expect(toReportRow(new UnknownScriptFound(detectionTarget, timestamp, inline), inventory, 'checkout', null).observed).not.toHaveProperty('frame')
  })

  it('keeps the rowId independent of the frame, so rows stay stable across runs', () => {
    const inventory = buildInventory()
    const base = makeScript({ name: 'https://cdn.vendor.example/c.js', url: 'https://cdn.vendor.example/c.js' })
    const bound = toReportRow(new UnknownScriptFound(detectionTarget, timestamp, { ...base, frameUrl: VENDOR_FRAME, frameReadings: { issuedTracked: true, issued: VENDOR_FRAME, responded: VENDOR_FRAME } }), inventory, 'checkout', null)
    const unbound = toReportRow(new UnknownScriptFound(detectionTarget, timestamp, { ...base, frameReadings: { issuedTracked: true, issued: 'about:blank', responded: VENDOR_FRAME } }), inventory, 'checkout', null)
    expect(bound.rowId).toBe(unbound.rowId)
  })

  describe('the HTML page', () => {
    const render = (frameUrl: string | undefined, frameReadings: FrameReadings): string => {
      const collector = new ReportCollector()
      const script = makeScript({ name: 'https://cdn.vendor.example/c.js', url: 'https://cdn.vendor.example/c.js', ...(frameUrl !== undefined ? { frameUrl } : {}), frameReadings })
      collector.recordTargetRun({ inventory: buildInventory(), target: detectionTarget, comparisonResults: [new UnknownScriptFound(detectionTarget, timestamp, script)] })
      return renderReportHtml(collector.build('detection', runContext())!)
    }

    it('says why a script is not bound to a frame, with both readings', () => {
      const html = render(undefined, { issuedTracked: true, issued: 'about:blank', responded: VENDOR_FRAME })
      expect(html).toContain('not bound to a frame: no frame recorded when the request was sent')
      expect(html).toContain(escapeHtml('about:blank'))
      expect(html).toContain(escapeHtml(VENDOR_FRAME_REDACTED))
      expect(html).not.toContain('secret')
    })

    it.each([
      ['a bound script', VENDOR_FRAME, { issuedTracked: true, issued: VENDOR_FRAME, responded: VENDOR_FRAME }],
      ['a script with no frame at all (the common case: workers)', undefined, { issuedTracked: true }],
    ] as const)('says nothing for %s', (_label, frameUrl, readings) => {
      expect(render(frameUrl, readings)).not.toContain('not bound to a frame')
    })
  })
})
