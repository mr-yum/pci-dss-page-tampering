import type { Browser, ElementHandle, Frame, HTTPRequest, Page } from 'puppeteer'

import { SCRIPT_BODY_WITHOUT_RESPONSE_REASON, SCRIPT_REQUEST_FRAME_DETACHED_REASON } from '../handlers/script.js'
import type { DetectionSummary } from '../types/detection.js'
import type { PuppeteerLocatorAction } from '../types/puppeteer.js'
import type { Target } from '../types/target.js'
import { describeWaitFailure, DetectionService, frameSessionOf } from './detection.js'

jest.mock('puppeteer', () => ({
  TimeoutError: class TimeoutError extends Error {},
}))

type DetectionServiceInternals = {
  applyRealisticUserAgent(page: Page, browser: Browser): Promise<void>
  detectAttempt(browser: Browser, target: Target): Promise<DetectionSummary>
  executeAction(page: Page, actionTarget: { context: Page | Frame; element?: ElementHandle<Element> }, step: PuppeteerLocatorAction, target: Target, browser: Browser, markRetryBoundary?: () => void): Promise<void>
  navigateToTarget(page: Page, url: string, target: Target, deadline?: number): Promise<void>
  sleep(ms: number): Promise<void>
  waitForActionTarget(page: Page, step: PuppeteerLocatorAction, timeout?: number): Promise<{ context: Page | Frame; element?: ElementHandle<Element> }>
  waitForInitialActionTarget(page: Page, step: PuppeteerLocatorAction, navigationUrl: string, target: Target, deadline?: number): Promise<{ context: Page | Frame; element?: ElementHandle<Element> }>
  waitForRecoverableActionTarget(page: Page, step: PuppeteerLocatorAction, target: Target): Promise<{ context: Page | Frame; element?: ElementHandle<Element> }>
  waitForStepDelay(delay: number, stepIndex: number, initialWorkflowDeadline: number): Promise<void>
  redactFrameUrl(url: string): string
  frameBodyRetention(page: Page, target: Target, onBodyFinished: (requestId: string) => void): (frame: Frame | null) => void
}

const target = {} as Target
const browser = {} as Browser

function serviceInternals(): DetectionServiceInternals {
  return new DetectionService() as unknown as DetectionServiceInternals
}

describe('DetectionService framed workflow actions', () => {
  afterEach(() => jest.restoreAllMocks())

  it('retries a transient workflow failure in a fresh attempt and discards the failed result', async () => {
    const timeoutError = Object.assign(new Error('payment frame did not render'), { name: 'TimeoutError' })
    const summary = { target: {} } as DetectionSummary
    const logger = { log: jest.fn() }
    const workflowTarget = { workflow: { definition: { retry: { maxAttempts: 2 }, steps: [] } }, logger } as unknown as Target
    const service = serviceInternals()
    service.detectAttempt = jest.fn().mockRejectedValueOnce(timeoutError).mockResolvedValueOnce(summary)
    service.sleep = jest.fn().mockResolvedValue(undefined)

    await expect((service as unknown as DetectionService).detect(browser, workflowTarget)).resolves.toBe(summary)

    expect(service.detectAttempt).toHaveBeenCalledTimes(2)
    expect(service.sleep).toHaveBeenCalledWith(1000)
    expect(logger.log).toHaveBeenCalledWith('Transient workflow failure before retry boundary; starting a fresh browser context (2/2).')
    expect(logger.log).toHaveBeenCalledWith('Workflow recovered successfully on attempt 2/2.')
  })

  it('does not replay a non-transient workflow failure', async () => {
    const validationError = new Error('Untrusted frame origin')
    const workflowTarget = { workflow: { definition: { steps: [] } }, logger: { log: jest.fn() } } as unknown as Target
    const service = serviceInternals()
    service.detectAttempt = jest.fn().mockRejectedValue(validationError)
    service.sleep = jest.fn().mockResolvedValue(undefined)

    await expect((service as unknown as DetectionService).detect(browser, workflowTarget)).rejects.toBe(validationError)
    expect(service.detectAttempt).toHaveBeenCalledTimes(1)
    expect(service.sleep).not.toHaveBeenCalled()
  })

  it('marks a response-synchronized click as a retry boundary immediately before dispatch', async () => {
    const callOrder: string[] = []
    const page = {
      waitForResponse: jest.fn().mockResolvedValue({}),
    } as unknown as Page
    const element = {
      evaluate: jest.fn().mockImplementation(async () => {
        callOrder.push('click')
      }),
      dispose: jest.fn().mockResolvedValue(undefined),
    } as unknown as ElementHandle<Element>
    const step: PuppeteerLocatorAction = {
      description: 'Submit payment',
      querySelector: 'button[type="submit"]',
      action: { type: 'click', waitForNavigation: false, waitForResponse: '^https://api\\.payments\\.example/submit$' },
      delay: 0,
    }

    await serviceInternals().executeAction(page, { context: page, element }, step, target, browser, () => callOrder.push('boundary'))

    expect(callOrder).toEqual(['boundary', 'click'])
  })

  it('does not retry a transient failure after an action crosses the retry boundary', async () => {
    const timeoutError = Object.assign(new Error('payment response timed out'), { name: 'TimeoutError' })
    const page = {
      setDefaultTimeout: jest.fn(),
      setCacheEnabled: jest.fn().mockResolvedValue(undefined),
      setDefaultNavigationTimeout: jest.fn(),
      evaluateOnNewDocument: jest.fn().mockResolvedValue(undefined),
      on: jest.fn().mockReturnThis(),
      url: jest.fn().mockReturnValue('https://checkout.example.test/pay'),
    } as unknown as Page
    const context = {
      newPage: jest.fn().mockResolvedValue(page),
      close: jest.fn().mockResolvedValue(undefined),
    }
    const workflowBrowser = {
      createBrowserContext: jest.fn().mockResolvedValue(context),
    } as unknown as Browser
    const workflowTarget = {
      url: 'https://checkout.example.test/pay',
      workflowId: 'default',
      workflow: {
        definition: {
          retry: { maxAttempts: 2 },
          steps: [{ description: 'Submit payment', waitFor: [{ type: 'button', identifier: 'Submit' }], action: { type: 'click', waitForResponse: '^https://api\\.example\\.test/pay$' } }],
        },
      },
      logger: { log: jest.fn(), error: jest.fn() },
    } as unknown as Target
    const service = serviceInternals()
    service.applyRealisticUserAgent = jest.fn().mockResolvedValue(undefined)
    service.navigateToTarget = jest.fn().mockResolvedValue(undefined)
    service.waitForInitialActionTarget = jest.fn().mockResolvedValue({ context: page })
    service.executeAction = jest.fn().mockImplementation(async (_page, _actionTarget, _step, _target, _browser, markRetryBoundary) => {
      markRetryBoundary?.()
      throw timeoutError
    })
    service.sleep = jest.fn().mockResolvedValue(undefined)

    await expect((service as unknown as DetectionService).detect(workflowBrowser, workflowTarget)).rejects.toBe(timeoutError)

    expect(workflowBrowser.createBrowserContext).toHaveBeenCalledTimes(1)
    expect(context.close).toHaveBeenCalledTimes(1)
    expect(service.sleep).not.toHaveBeenCalled()
  })

  it('retries a transient initial navigation failure', async () => {
    const page = {
      goto: jest.fn().mockRejectedValueOnce(new Error('net::ERR_NETWORK_CHANGED at https://example.com')).mockResolvedValue(null),
    } as unknown as Page
    const logger = { log: jest.fn() }
    const workflowTarget = { logger } as unknown as Target
    const service = serviceInternals()
    service.sleep = jest.fn().mockResolvedValue(undefined)

    await service.navigateToTarget(page, 'https://example.com', workflowTarget)

    expect(page.goto).toHaveBeenCalledTimes(2)
    expect(page.goto).toHaveBeenCalledWith('https://example.com', { waitUntil: 'networkidle2', timeout: 120000 })
    expect(service.sleep).toHaveBeenCalledWith(1000)
    expect(logger.log).toHaveBeenCalledWith('Transient initial navigation failure; retrying (2/3).')
  })

  it('fails after exhausting transient initial navigation retries', async () => {
    const firstError = new Error('Navigating frame was detached')
    const secondError = new Error('Navigating frame was detached')
    const finalError = new Error('Navigating frame was detached')
    const page = {
      goto: jest.fn().mockRejectedValueOnce(firstError).mockRejectedValueOnce(secondError).mockRejectedValueOnce(finalError),
    } as unknown as Page
    const workflowTarget = { logger: { log: jest.fn() } } as unknown as Target
    const service = serviceInternals()
    service.sleep = jest.fn().mockResolvedValue(undefined)

    await expect(service.navigateToTarget(page, 'https://example.com', workflowTarget)).rejects.toBe(finalError)

    expect(page.goto).toHaveBeenCalledTimes(3)
    expect(service.sleep).toHaveBeenNthCalledWith(1, 1000)
    expect(service.sleep).toHaveBeenNthCalledWith(2, 2000)
  })

  it('bounds navigation retries by the shared initial workflow deadline', async () => {
    const timeoutError = Object.assign(new Error('navigation timed out'), { name: 'TimeoutError' })
    let now = 0
    jest.spyOn(Date, 'now').mockImplementation(() => now)
    const page = {
      goto: jest.fn().mockImplementation(async (_url: string, options: { timeout: number }) => {
        now += options.timeout
        throw timeoutError
      }),
    } as unknown as Page
    const workflowTarget = { logger: { log: jest.fn() } } as unknown as Target
    const service = serviceInternals()
    service.sleep = jest.fn().mockResolvedValue(undefined)

    await expect(service.navigateToTarget(page, 'https://example.com', workflowTarget, 150000)).rejects.toBe(timeoutError)

    expect(page.goto).toHaveBeenNthCalledWith(1, 'https://example.com', { waitUntil: 'networkidle2', timeout: 120000 })
    expect(page.goto).toHaveBeenNthCalledWith(2, 'https://example.com', { waitUntil: 'networkidle2', timeout: 30000 })
    expect(page.goto).toHaveBeenCalledTimes(2)
  })

  it('caps the first step delay at the shared initial workflow deadline', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(1000)
    const service = serviceInternals()
    service.sleep = jest.fn().mockResolvedValue(undefined)

    await expect(service.waitForStepDelay(6000, 0, 6000)).rejects.toThrow('Timed out preparing initial workflow content')

    expect(service.sleep).toHaveBeenCalledWith(5000)
  })

  it('reloads when the first workflow selector does not render', async () => {
    const firstTimeout = Object.assign(new Error('selector did not render'), { name: 'TimeoutError' })
    const wait = jest.fn().mockRejectedValueOnce(firstTimeout).mockResolvedValue(undefined)
    const setTimeout = jest.fn().mockReturnValue({ wait })
    const page = {
      getDefaultTimeout: jest.fn().mockReturnValue(120000),
      locator: jest.fn().mockReturnValue({ setTimeout }),
      goto: jest.fn().mockResolvedValue(null),
    } as unknown as Page
    const logger = { log: jest.fn() }
    const workflowTarget = { logger } as unknown as Target
    const step: PuppeteerLocatorAction = {
      description: 'Select booking slot',
      querySelector: '[data-testid="availability-slot-group"] button:enabled',
      action: { type: 'click', waitForNavigation: false },
      delay: 0,
    }

    await expect(serviceInternals().waitForInitialActionTarget(page, step, 'https://booking.example.com/venue', workflowTarget)).resolves.toEqual({ context: page })

    expect(setTimeout).toHaveBeenNthCalledWith(1, 30000)
    expect(setTimeout).toHaveBeenNthCalledWith(2, 30000)
    expect(page.goto).toHaveBeenCalledWith('https://booking.example.com/venue', { waitUntil: 'networkidle2', timeout: 120000 })
    expect(logger.log).toHaveBeenCalledWith('Initial workflow content did not render; reloading (2/3).')
  })

  it('reloads once when an opted-in later target does not render', async () => {
    const firstTimeout = Object.assign(new Error('payment frame did not render'), { name: 'TimeoutError' })
    const recoveredTarget = { context: {} as Frame, element: {} as ElementHandle<Element> }
    const page = {
      getDefaultTimeout: jest.fn().mockReturnValue(120000),
      url: jest.fn().mockReturnValue('https://checkout.example.com/pay?new=true'),
      goto: jest.fn().mockResolvedValue(null),
    } as unknown as Page
    const logger = { log: jest.fn() }
    const workflowTarget = { logger } as unknown as Target
    const step: PuppeteerLocatorAction = {
      description: 'Enter card number',
      querySelector: 'input[name="cardnumber"]',
      frameUrl: '^https://payments\\.example\\.com/card-frame$',
      action: { type: 'input', value: '1234567890123456' },
      delay: 0,
      reloadOnMissingTarget: true,
    }
    const service = serviceInternals()
    service.waitForActionTarget = jest.fn().mockRejectedValueOnce(firstTimeout).mockResolvedValueOnce(recoveredTarget)

    await expect(service.waitForRecoverableActionTarget(page, step, workflowTarget)).resolves.toBe(recoveredTarget)

    expect(service.waitForActionTarget).toHaveBeenNthCalledWith(1, page, step, 30000)
    expect(page.goto).toHaveBeenCalledWith('https://checkout.example.com/pay?new=true', { waitUntil: 'networkidle2' })
    expect(service.waitForActionTarget).toHaveBeenNthCalledWith(2, page, step)
    expect(logger.log).toHaveBeenCalledWith('Workflow target did not render; reloading the current page once before retrying.')
  })

  it('refuses missing-target recovery from a non-HTTPS page', async () => {
    const firstTimeout = Object.assign(new Error('target did not render'), { name: 'TimeoutError' })
    const page = {
      getDefaultTimeout: jest.fn().mockReturnValue(120000),
      url: jest.fn().mockReturnValue('data:text/html,untrusted'),
      goto: jest.fn(),
    } as unknown as Page
    const step: PuppeteerLocatorAction = {
      description: 'Enter card number',
      querySelector: 'input[name="cardnumber"]',
      frameUrl: '^https://payments\\.example\\.com/card-frame$',
      action: { type: 'input', value: '1234567890123456' },
      delay: 0,
      reloadOnMissingTarget: true,
    }
    const service = serviceInternals()
    service.waitForActionTarget = jest.fn().mockRejectedValue(firstTimeout)

    await expect(service.waitForRecoverableActionTarget(page, step, { logger: { log: jest.fn() } } as unknown as Target)).rejects.toThrow('Missing-target recovery requires a current HTTPS page URL')
    expect(page.goto).not.toHaveBeenCalled()
  })

  it('refuses missing-target recovery for an unframed step after an HTTPS redirect', async () => {
    const page = {
      getDefaultTimeout: jest.fn().mockReturnValue(120000),
      url: jest.fn().mockReturnValue('https://attacker.example/checkout'),
      goto: jest.fn(),
    } as unknown as Page
    const step: PuppeteerLocatorAction = {
      description: 'Enter verification code',
      querySelector: 'input[name="code"]',
      action: { type: 'input', value: '123456' },
      delay: 0,
      reloadOnMissingTarget: true,
    }

    await expect(serviceInternals().waitForRecoverableActionTarget(page, step, { logger: { log: jest.fn() } } as unknown as Target)).rejects.toThrow('Missing-target recovery requires a trusted frameUrl')
    expect(page.goto).not.toHaveBeenCalled()
  })

  it('re-resolves a main-page input when the visible element is replaced', async () => {
    const clickWait = jest.fn().mockResolvedValue(true)
    let clickMapper: ((element: HTMLElement) => boolean) | undefined
    const map = jest.fn().mockImplementation((mapper: (element: HTMLElement) => boolean) => {
      clickMapper = mapper
      return { wait: clickWait }
    })
    const setVisibility = jest.fn().mockReturnValue({ map })
    const fill = jest.fn().mockResolvedValue(undefined)
    const fillStableBox = jest.fn().mockReturnValue({ fill })
    const domClick = jest.fn()
    const clickHandle = {
      evaluate: jest.fn().mockImplementation(async (evaluate) => evaluate({ click: domClick, disabled: false, isConnected: true })),
      dispose: jest.fn().mockResolvedValue(undefined),
    }
    const page = {
      locator: jest.fn().mockReturnValueOnce({ setVisibility }).mockReturnValueOnce({ setWaitForStableBoundingBox: fillStableBox }),
      $: jest.fn().mockResolvedValue(clickHandle),
    } as unknown as Page
    const step: PuppeteerLocatorAction = {
      description: 'Enter guest name',
      querySelector: 'input[name="name"]',
      action: { type: 'input', value: 'PCI Monitor' },
      delay: 0,
    }

    await serviceInternals().executeAction(page, { context: page }, step, target, browser)

    expect(page.locator).toHaveBeenNthCalledWith(1, step.querySelector)
    expect(setVisibility).toHaveBeenCalledWith('visible')
    expect(map).toHaveBeenCalledWith(expect.any(Function))
    expect(() => clickMapper?.({ isConnected: false } as unknown as HTMLElement)).toThrow('Element was replaced before it could be clicked')
    expect(() => clickMapper?.({ disabled: true, isConnected: true } as unknown as HTMLElement)).toThrow('Element is disabled')
    expect(clickMapper?.({ disabled: false, isConnected: true } as unknown as HTMLElement)).toBe(true)
    expect(domClick).toHaveBeenCalledTimes(1)
    expect(clickWait).toHaveBeenCalledTimes(1)
    expect(page.locator).toHaveBeenNthCalledWith(2, step.querySelector)
    expect(fillStableBox).toHaveBeenCalledWith(false)
    expect(fill).toHaveBeenCalledWith('PCI Monitor')
    expect(clickHandle.dispose).toHaveBeenCalledTimes(1)
  })

  it('re-resolves a main-page navigation target when an SPA replaces it', async () => {
    const clickWait = jest.fn().mockResolvedValue(true)
    let clickMapper: ((element: HTMLElement) => boolean) | undefined
    const map = jest.fn().mockImplementation((mapper: (element: HTMLElement) => boolean) => {
      clickMapper = mapper
      return { wait: clickWait }
    })
    const setVisibility = jest.fn().mockReturnValue({ map })
    const domClick = jest.fn()
    const clickHandle = {
      evaluate: jest.fn().mockImplementation(async (evaluate) => evaluate({ click: domClick, isConnected: true })),
      dispose: jest.fn().mockResolvedValue(undefined),
    }
    const page = {
      locator: jest.fn().mockReturnValue({ setVisibility }),
      $: jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(clickHandle),
    } as unknown as Page
    const step: PuppeteerLocatorAction = {
      description: 'Select a menu item',
      querySelector: 'a[href$="/item"]',
      action: { type: 'navigate', waitForNavigation: false },
      delay: 0,
    }

    await serviceInternals().executeAction(page, { context: page }, step, target, browser)

    expect(() => clickMapper?.({ isConnected: false } as unknown as HTMLElement)).toThrow('Element was replaced before it could be clicked')
    expect(clickMapper?.({ isConnected: true } as unknown as HTMLElement)).toBe(true)
    expect(page.$).toHaveBeenCalledTimes(2)
    expect(domClick).toHaveBeenCalledTimes(1)
    expect(clickWait).toHaveBeenCalledTimes(2)
    expect(clickHandle.dispose).toHaveBeenCalledTimes(1)
  })

  it('paces input into a pinned payment frame field', async () => {
    const frame = {} as Frame
    const input = { click: jest.fn(), focus: jest.fn(), select: jest.fn(), value: '' }
    const element = {
      evaluate: jest.fn().mockImplementation(async (callback) => callback(input)),
      type: jest.fn().mockImplementation(async () => {
        input.value = '9999 9999 9999 9991'
      }),
      dispose: jest.fn().mockResolvedValue(undefined),
    } as unknown as ElementHandle<Element>
    const step: PuppeteerLocatorAction = {
      description: 'Enter card number',
      querySelector: 'input[name="cardnumber"]',
      frameUrl: '^https://payments\\.example\\.com/card-frame$',
      action: { type: 'input', value: '9999999999999991' },
      delay: 0,
    }

    await serviceInternals().executeAction({} as Page, { context: frame, element }, step, target, browser)

    expect(element.evaluate).toHaveBeenCalledTimes(2)
    expect(element.type).toHaveBeenCalledWith('9999999999999991', { delay: 25 })
    expect(element.dispose).toHaveBeenCalledTimes(1)
  })

  it('retypes a framed payment value that was not fully retained', async () => {
    const frame = {} as Frame
    const input = { click: jest.fn(), focus: jest.fn(), select: jest.fn(), value: '' }
    const element = {
      evaluate: jest.fn().mockImplementation(async (callback) => callback(input)),
      type: jest
        .fn()
        .mockImplementationOnce(async () => {
          input.value = '1234 5678 9012'
        })
        .mockImplementationOnce(async () => {
          input.value = '1234 5678 9012 3456'
        }),
      dispose: jest.fn().mockResolvedValue(undefined),
    } as unknown as ElementHandle<Element>
    const step: PuppeteerLocatorAction = {
      description: 'Enter card number',
      querySelector: 'input[name="cardnumber"]',
      frameUrl: '^https://payments\\.example\\.com/card-frame$',
      action: { type: 'input', value: '1234567890123456' },
      delay: 0,
    }

    await serviceInternals().executeAction({} as Page, { context: frame, element }, step, target, browser)

    expect(element.type).toHaveBeenCalledTimes(2)
    expect(input.select).toHaveBeenCalledTimes(1)
    expect(element.dispose).toHaveBeenCalledTimes(1)
  })

  it.each([
    { firstCandidate: { isConnected: false }, outcome: 'detached' },
    { firstCandidate: { disabled: true, isConnected: true }, outcome: 'disabled' },
  ])('safely retries a final pre-click $outcome outcome', async ({ firstCandidate }) => {
    const map = jest.fn().mockReturnValue({ wait: jest.fn().mockResolvedValue(true) })
    const setVisibility = jest.fn().mockReturnValue({ map })
    const domClick = jest.fn()
    const firstHandle = {
      evaluate: jest.fn().mockImplementation(async (evaluate) => evaluate(firstCandidate)),
      dispose: jest.fn().mockResolvedValue(undefined),
    }
    const liveHandle = {
      evaluate: jest.fn().mockImplementation(async (evaluate) => evaluate({ click: domClick, disabled: false, isConnected: true })),
      dispose: jest.fn().mockResolvedValue(undefined),
    }
    const page = {
      locator: jest.fn().mockReturnValue({ setVisibility }),
      $: jest.fn().mockResolvedValueOnce(firstHandle).mockResolvedValueOnce(liveHandle),
    } as unknown as Page
    const step: PuppeteerLocatorAction = {
      description: 'Select a menu item',
      querySelector: 'a[href$="/item"]',
      action: { type: 'navigate', waitForNavigation: false },
      delay: 0,
    }

    await serviceInternals().executeAction(page, { context: page }, step, target, browser)

    expect(page.$).toHaveBeenCalledTimes(2)
    expect(domClick).toHaveBeenCalledTimes(1)
    expect(firstHandle.dispose).toHaveBeenCalledTimes(1)
    expect(liveHandle.dispose).toHaveBeenCalledTimes(1)
  })

  it('does not retry an ambiguous main-page click failure', async () => {
    const map = jest.fn().mockReturnValue({ wait: jest.fn().mockResolvedValue(true) })
    const setVisibility = jest.fn().mockReturnValue({ map })
    const ambiguousFailure = new Error('Execution context was destroyed after dispatch')
    const clickHandle = {
      evaluate: jest.fn().mockRejectedValue(ambiguousFailure),
      dispose: jest.fn().mockResolvedValue(undefined),
    }
    const page = {
      locator: jest.fn().mockReturnValue({ setVisibility }),
      $: jest.fn().mockResolvedValue(clickHandle),
    } as unknown as Page
    const step: PuppeteerLocatorAction = {
      description: 'Submit payment',
      querySelector: 'button[type="submit"]',
      action: { type: 'click', waitForNavigation: false },
      delay: 0,
    }

    await expect(serviceInternals().executeAction(page, { context: page }, step, target, browser)).rejects.toBe(ambiguousFailure)
    expect(page.$).toHaveBeenCalledTimes(1)
    expect(clickHandle.evaluate).toHaveBeenCalledTimes(1)
    expect(clickHandle.dispose).toHaveBeenCalledTimes(1)
  })

  it("applies the parent page's timeouts to a popup workflow", async () => {
    let popupListener: ((popup: Page) => void) | undefined
    const popupPage = {
      on: jest.fn().mockReturnThis(),
      setDefaultTimeout: jest.fn(),
      setDefaultNavigationTimeout: jest.fn(),
      setUserAgent: jest.fn().mockResolvedValue(undefined),
    } as unknown as Page
    const page = {
      on: jest.fn().mockImplementation((event: string, listener: (popup: Page) => void) => {
        if (event === 'popup') popupListener = listener
      }),
      off: jest.fn(),
      getDefaultTimeout: jest.fn().mockReturnValue(120000),
      getDefaultNavigationTimeout: jest.fn().mockReturnValue(90000),
    } as unknown as Page
    const element = {
      evaluate: jest.fn().mockImplementation(async () => popupListener?.(popupPage)),
      dispose: jest.fn().mockResolvedValue(undefined),
    } as unknown as ElementHandle<Element>
    const workflowBrowser = {
      userAgent: jest.fn().mockResolvedValue('Mozilla/5.0 HeadlessChrome/140.0.0.0'),
      version: jest.fn().mockResolvedValue('HeadlessChrome/140.0.0.0'),
    } as unknown as Browser
    const step: PuppeteerLocatorAction = {
      description: 'Open payment popup',
      querySelector: 'button[type="submit"]',
      action: { type: 'clickPopup', steps: [], waitForNavigation: false },
      delay: 0,
    }

    await serviceInternals().executeAction(page, { context: page, element }, step, target, workflowBrowser)

    expect(popupPage.setDefaultTimeout).toHaveBeenCalledWith(120000)
    expect(popupPage.setDefaultNavigationTimeout).toHaveBeenCalledWith(90000)
  })

  it('waits for navigation on the selected frame', async () => {
    const callOrder: string[] = []
    const frame = {
      waitForNavigation: jest.fn().mockImplementation(() => {
        callOrder.push('wait')
        return Promise.resolve(null)
      }),
    } as unknown as Frame
    const element = {
      evaluate: jest.fn().mockImplementation(() => {
        callOrder.push('click')
        return Promise.resolve(undefined)
      }),
      dispose: jest.fn().mockResolvedValue(undefined),
    } as unknown as ElementHandle<Element>
    const page = {
      waitForNavigation: jest.fn().mockReturnValue(new Promise(() => undefined)),
    } as unknown as Page
    const step: PuppeteerLocatorAction = {
      description: 'Continue inside payment frame',
      querySelector: 'button[type="submit"]',
      frameUrl: '^https://payments\\.example\\.com/card-frame$',
      action: { type: 'click', waitForNavigation: true },
      delay: 0,
    }

    await serviceInternals().executeAction(page, { context: frame, element }, step, target, browser)

    expect(frame.waitForNavigation).toHaveBeenCalledTimes(1)
    expect(page.waitForNavigation).toHaveBeenCalledTimes(1)
    expect(callOrder).toEqual(['wait', 'click'])
  })

  it('registers a response waiter before clicking and waits for the matching response', async () => {
    const callOrder: string[] = []
    const matchingResponse = {
      url: () => 'https://api.payments.example/v1/payment_methods?client=browser',
      request: () => ({ method: () => 'POST' }),
      status: () => 402,
      content: jest.fn().mockImplementation(async () => {
        callOrder.push('body')
        return new TextEncoder().encode('{"error":{"code":"card_declined"}}')
      }),
    }
    const page = {
      waitForResponse: jest.fn().mockImplementation(async (predicate: (response: { url(): string; request(): { method(): string }; status(): number; content(): Promise<Uint8Array> }) => Promise<boolean>) => {
        callOrder.push('wait')
        const preflightResponse = {
          url: matchingResponse.url,
          request: () => ({ method: () => 'OPTIONS' }),
          status: () => 204,
          content: jest.fn().mockResolvedValue(new Uint8Array()),
        }
        expect(await predicate(preflightResponse)).toBe(false)
        expect(preflightResponse.content).not.toHaveBeenCalled()
        expect(
          await predicate({
            url: () => 'https://api.payments.example/v1/other',
            request: () => ({ method: () => 'POST' }),
            status: () => 402,
            content: jest.fn().mockResolvedValue(new Uint8Array()),
          }),
        ).toBe(false)
        expect(
          await predicate({
            url: matchingResponse.url,
            request: () => ({ method: () => 'GET' }),
            status: () => 402,
            content: jest.fn().mockResolvedValue(new Uint8Array()),
          }),
        ).toBe(false)
        expect(
          await predicate({
            url: matchingResponse.url,
            request: () => ({ method: () => 'POST' }),
            status: () => 500,
            content: jest.fn().mockResolvedValue(new Uint8Array()),
          }),
        ).toBe(false)
        const wrongBodyResponse = {
          url: matchingResponse.url,
          request: () => ({ method: () => 'POST' }),
          status: () => 402,
          content: jest.fn().mockResolvedValue(new TextEncoder().encode('{"error":{"code":"rate_limit"}}')),
        }
        expect(await predicate(wrongBodyResponse)).toBe(false)
        expect(wrongBodyResponse.content).toHaveBeenCalledTimes(1)
        const unavailableBodyResponse = {
          url: matchingResponse.url,
          request: () => ({ method: () => 'POST' }),
          status: () => 402,
          content: jest.fn().mockRejectedValue(new Error('Response body is unavailable')),
        }
        expect(await predicate(unavailableBodyResponse)).toBe(false)
        expect(unavailableBodyResponse.content).toHaveBeenCalledTimes(1)
        expect(await predicate(matchingResponse)).toBe(true)
        return matchingResponse
      }),
    } as unknown as Page
    const element = {
      evaluate: jest.fn().mockImplementation(() => {
        callOrder.push('click')
        return Promise.resolve(undefined)
      }),
      dispose: jest.fn().mockResolvedValue(undefined),
    } as unknown as ElementHandle<Element>
    const step: PuppeteerLocatorAction = {
      description: 'Submit payment details',
      querySelector: 'button[type="submit"]',
      action: {
        type: 'click',
        waitForNavigation: false,
        waitForResponse: '^https://api\\.payments\\.example/v1/payment_methods(?:\\?.*)?$',
        waitForResponseTimeout: 240000,
        waitForResponseMethod: 'POST',
        waitForResponseStatuses: [200, 402],
        waitForResponseBody: '"code"\\s*:\\s*"card_declined"',
      },
      delay: 0,
      postActionDelay: 2500,
    }

    const service = serviceInternals()
    service.sleep = jest.fn().mockImplementation(async () => {
      callOrder.push('settle')
    })
    await service.executeAction(page, { context: page, element }, step, target, browser)

    expect(page.waitForResponse).toHaveBeenCalledTimes(1)
    expect(page.waitForResponse).toHaveBeenCalledWith(expect.any(Function), { timeout: 240000 })
    expect(matchingResponse.content).toHaveBeenCalledTimes(1)
    expect(service.sleep).toHaveBeenCalledWith(2500)
    expect(callOrder).toEqual(['wait', 'click', 'body', 'settle'])
  })

  it('accepts an unavailable response body when no body matcher is configured', async () => {
    const response = {
      url: () => 'https://api.payments.example/v1/payment_methods',
      request: () => ({ method: () => 'POST' }),
      status: () => 200,
      content: jest.fn().mockRejectedValue(new Error('Response body is unavailable')),
    }
    const page = {
      waitForResponse: jest.fn().mockImplementation(async (predicate: (candidate: typeof response) => Promise<boolean>) => {
        expect(await predicate(response)).toBe(true)
        return response
      }),
    } as unknown as Page
    const element = {
      evaluate: jest.fn().mockResolvedValue(undefined),
      dispose: jest.fn().mockResolvedValue(undefined),
    } as unknown as ElementHandle<Element>
    const step: PuppeteerLocatorAction = {
      description: 'Submit payment details',
      querySelector: 'button[type="submit"]',
      action: {
        type: 'click',
        waitForNavigation: false,
        waitForResponse: '^https://api\\.payments\\.example/v1/payment_methods$',
        waitForResponseMethod: 'POST',
        waitForResponseStatuses: [200],
      },
      delay: 0,
    }

    await serviceInternals().executeAction(page, { context: page, element }, step, target, browser)

    expect(response.content).toHaveBeenCalledTimes(1)
  })

  it('accepts a parent navigation triggered from a selected frame', async () => {
    const frame = {
      waitForNavigation: jest.fn().mockRejectedValue(new Error('frame detached')),
    } as unknown as Frame
    const element = {
      evaluate: jest.fn().mockResolvedValue(undefined),
      dispose: jest.fn().mockResolvedValue(undefined),
    } as unknown as ElementHandle<Element>
    const page = {
      waitForNavigation: jest.fn().mockResolvedValue(null),
    } as unknown as Page
    const step: PuppeteerLocatorAction = {
      description: 'Complete payment from frame',
      querySelector: 'button[type="submit"]',
      frameUrl: '^https://payments\\.example\\.com/card-frame$',
      action: { type: 'click', waitForNavigation: true },
      delay: 0,
    }

    await expect(serviceInternals().executeAction(page, { context: frame, element }, step, target, browser)).resolves.toBeUndefined()
  })

  it('focuses a selected frame element before pressing Escape', async () => {
    const frame = {} as Frame
    const element = {
      focus: jest.fn().mockResolvedValue(undefined),
      dispose: jest.fn().mockResolvedValue(undefined),
    } as unknown as ElementHandle<Element>
    const page = {
      keyboard: { press: jest.fn().mockResolvedValue(undefined) },
    } as unknown as Page
    const step: PuppeteerLocatorAction = {
      description: 'Dismiss payment frame dialog',
      querySelector: '[role="dialog"]',
      frameUrl: '^https://payments\\.example\\.com/',
      action: { type: 'escape' },
      delay: 0,
    }

    await serviceInternals().executeAction(page, { context: frame, element }, step, target, browser)

    expect(element.focus).toHaveBeenCalledTimes(1)
    expect(page.keyboard.press).toHaveBeenCalledWith('Escape')
  })

  it('never selects the main frame for a frameUrl step', async () => {
    const mainFrame = {
      url: jest.fn().mockReturnValue('https://payments.example.com/checkout'),
      waitForSelector: jest.fn(),
    } as unknown as Frame
    const element = {
      dispose: jest.fn().mockResolvedValue(undefined),
    }
    const childFrame = {
      url: jest.fn().mockReturnValue('https://payments.example.com/card-frame'),
      waitForSelector: jest.fn().mockResolvedValue(element),
    } as unknown as Frame
    const page = {
      getDefaultTimeout: jest.fn().mockReturnValue(1000),
      frames: jest.fn().mockReturnValue([mainFrame, childFrame]),
      mainFrame: jest.fn().mockReturnValue(mainFrame),
    } as unknown as Page
    const step: PuppeteerLocatorAction = {
      description: 'Enter card number',
      querySelector: 'input[name="cardnumber"]',
      frameUrl: '^https://payments\\.example\\.com/',
      action: { type: 'input', value: 'test value' },
      delay: 0,
    }

    await expect(serviceInternals().waitForActionTarget(page, step)).resolves.toEqual({ context: childFrame, element })
    expect(mainFrame.waitForSelector).not.toHaveBeenCalled()
    expect(childFrame.waitForSelector).toHaveBeenCalledWith(step.querySelector, { visible: true, timeout: expect.any(Number), signal: expect.any(AbortSignal) })
  })

  // A frame whose wait is still pending: it answers only when aborted.
  function pendingFrame(url: string): Frame & { signals: AbortSignal[] } {
    const signals: AbortSignal[] = []
    return {
      signals,
      url: jest.fn().mockReturnValue(url),
      waitForSelector: jest.fn((_selector: string, options: { signal: AbortSignal }) => {
        signals.push(options.signal)
        return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
      }),
    } as unknown as Frame & { signals: AbortSignal[] }
  }

  const splitFieldStep: PuppeteerLocatorAction = {
    description: 'Enter card expiry',
    querySelector: 'input[name="exp-date"]',
    frameUrl: '^https://payments\\.example\\.com/card-frame$',
    action: { type: 'input', value: '1229' },
    delay: 0,
  }

  it('gives every matching frame one wait lasting the whole deadline, not a short slice each', async () => {
    // The regression this pins: a 100 ms wait per frame, frame after frame,
    // never completes when each round trip into a busy frame outlasts it.
    const mainFrame = {} as Frame
    const numberFrame = pendingFrame('https://payments.example.com/card-frame')
    const element = { dispose: jest.fn() }
    const expiryFrame = {
      url: jest.fn().mockReturnValue('https://payments.example.com/card-frame'),
      waitForSelector: jest.fn(() => new Promise((resolve) => setTimeout(() => resolve(element), 300))),
    } as unknown as Frame
    const page = {
      getDefaultTimeout: jest.fn().mockReturnValue(5000),
      frames: jest.fn().mockReturnValue([mainFrame, numberFrame, expiryFrame]),
      mainFrame: jest.fn().mockReturnValue(mainFrame),
    } as unknown as Page

    await expect(serviceInternals().waitForActionTarget(page, splitFieldStep)).resolves.toEqual({ context: expiryFrame, element })
    expect(expiryFrame.waitForSelector).toHaveBeenCalledTimes(1)
    const [, options] = (expiryFrame.waitForSelector as jest.Mock).mock.calls[0] as [string, { timeout: number }]
    expect(options.timeout).toBeGreaterThan(4000)
    // The frame that never answered was waited in at the same time, and let go.
    expect(numberFrame.waitForSelector).toHaveBeenCalledTimes(1)
    expect(numberFrame.signals[0]!.aborted).toBe(true)
  })

  it('waits in a matching frame that attaches after the search began', async () => {
    const mainFrame = {} as Frame
    const element = { dispose: jest.fn() }
    const lateFrame = {
      url: jest.fn().mockReturnValue('https://payments.example.com/card-frame'),
      waitForSelector: jest.fn().mockResolvedValue(element),
    } as unknown as Frame
    const frames = jest.fn().mockReturnValue([mainFrame])
    const page = { getDefaultTimeout: jest.fn().mockReturnValue(5000), frames, mainFrame: jest.fn().mockReturnValue(mainFrame) } as unknown as Page
    setTimeout(() => frames.mockReturnValue([mainFrame, lateFrame]), 250)

    await expect(serviceInternals().waitForActionTarget(page, splitFieldStep)).resolves.toEqual({ context: lateFrame, element })
  })

  it('disposes the element a losing frame found after another frame won', async () => {
    const mainFrame = {} as Frame
    const winner = { dispose: jest.fn() }
    const loser = { dispose: jest.fn().mockResolvedValue(undefined) }
    const winningFrame = { url: jest.fn().mockReturnValue('https://payments.example.com/card-frame'), waitForSelector: jest.fn().mockResolvedValue(winner) } as unknown as Frame
    const losingFrame = {
      url: jest.fn().mockReturnValue('https://payments.example.com/card-frame'),
      waitForSelector: jest.fn(() => new Promise((resolve) => setTimeout(() => resolve(loser), 100))),
    } as unknown as Frame
    const page = { getDefaultTimeout: jest.fn().mockReturnValue(5000), frames: jest.fn().mockReturnValue([mainFrame, winningFrame, losingFrame]), mainFrame: jest.fn().mockReturnValue(mainFrame) } as unknown as Page

    await expect(serviceInternals().waitForActionTarget(page, splitFieldStep)).resolves.toEqual({ context: winningFrame, element: winner })
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(loser.dispose).toHaveBeenCalledTimes(1)
    expect(winner.dispose).not.toHaveBeenCalled()
  })

  it('waits in a frame again once it navigates back onto the pattern', async () => {
    const mainFrame = {} as Frame
    const offPattern = { dispose: jest.fn().mockResolvedValue(undefined) }
    const onPattern = { dispose: jest.fn() }
    const url = jest.fn().mockReturnValue('https://payments.example.com/card-frame')
    const frame = {
      url,
      waitForSelector: jest
        .fn()
        // Found while the frame was elsewhere: let go...
        .mockImplementationOnce(async () => {
          url.mockReturnValue('https://attacker.example.org/card-frame')
          setTimeout(() => url.mockReturnValue('https://payments.example.com/card-frame'), 250)
          return offPattern
        })
        // ...and found again once it is back.
        .mockResolvedValue(onPattern),
    } as unknown as Frame
    const page = { getDefaultTimeout: jest.fn().mockReturnValue(5000), frames: jest.fn().mockReturnValue([mainFrame, frame]), mainFrame: jest.fn().mockReturnValue(mainFrame) } as unknown as Page

    await expect(serviceInternals().waitForActionTarget(page, splitFieldStep)).resolves.toEqual({ context: frame, element: onPattern })
    expect(offPattern.dispose).toHaveBeenCalledTimes(1)
  })

  it('says what each same-URL frame held when a framed step times out', async () => {
    const mainFrame = { url: jest.fn().mockReturnValue('https://shop.example.com/checkout') } as unknown as Frame
    const cardUrl = 'https://payments.example.com/card-frame'
    const neverAnswers = (): Frame =>
      ({
        url: jest.fn().mockReturnValue(cardUrl),
        waitForSelector: jest.fn((_s: string, options: { signal: AbortSignal }) => new Promise((_r, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted'))))),
      }) as unknown as Frame
    const absent = Object.assign(neverAnswers(), { $: jest.fn().mockResolvedValue(null) })
    const hidden = Object.assign(neverAnswers(), { $: jest.fn().mockResolvedValue({ isVisible: jest.fn().mockResolvedValue(false), dispose: jest.fn().mockResolvedValue(undefined) }) })
    const visible = Object.assign(neverAnswers(), { $: jest.fn().mockResolvedValue({ isVisible: jest.fn().mockResolvedValue(true), dispose: jest.fn().mockResolvedValue(undefined) }) })
    const unreachable = Object.assign(neverAnswers(), { $: jest.fn().mockRejectedValue(Object.assign(new Error('Session closed'), { name: 'TargetCloseError' })) })
    const page = {
      getDefaultTimeout: jest.fn().mockReturnValue(200),
      frames: jest.fn().mockReturnValue([mainFrame, absent, hidden, visible, unreachable]),
      mainFrame: jest.fn().mockReturnValue(mainFrame),
    } as unknown as Page

    const error = (await serviceInternals()
      .waitForActionTarget(page, splitFieldStep)
      .catch((e: unknown) => e)) as Error

    // Puppeteer's TimeoutError still, so whole-workflow recovery treats it as
    // transient (this file's mock of the class does not set `name`).
    expect(error.constructor.name).toBe('TimeoutError')
    expect(error.message).toContain(`Matching frames: 4 (#1 ${cardUrl}: selector absent; #2 ${cardUrl}: selector present but not visible; #3 ${cardUrl}: selector visible; #4 ${cardUrl}: unreachable (TargetCloseError)).`)
    expect(error.message).toContain(`Observed frame URLs: https://shop.example.com/checkout, ${cardUrl} (×4)`)
  })

  it('keeps searching when frame-tree reads throw mid-teardown, instead of throwing from its timer', async () => {
    const mainFrame = {} as Frame
    const element = { dispose: jest.fn() }
    const teardown = (): never => {
      throw new Error('Requesting main frame too early!')
    }
    const frameUrl = jest.fn().mockImplementation(teardown)
    const cardFrame = { url: frameUrl, waitForSelector: jest.fn().mockResolvedValue(element) } as unknown as Frame
    const page = {
      getDefaultTimeout: jest.fn().mockReturnValue(5000),
      frames: jest.fn().mockImplementationOnce(teardown).mockReturnValue([mainFrame, cardFrame]),
      mainFrame: jest.fn().mockImplementationOnce(teardown).mockReturnValue(mainFrame),
    } as unknown as Page
    // Every read of the frame's URL throws until the tree settles.
    setTimeout(() => frameUrl.mockReturnValue('https://payments.example.com/card-frame'), 250)

    await expect(serviceInternals().waitForActionTarget(page, splitFieldStep)).resolves.toEqual({ context: cardFrame, element })
  })

  it('never waits in a frame while the main frame cannot be read', async () => {
    // With mainFrame() unreadable the main frame cannot be told apart, so no
    // frame is waited in at all.
    const topLevel = { url: jest.fn().mockReturnValue('https://payments.example.com/card-frame'), waitForSelector: jest.fn() } as unknown as Frame
    const page = {
      getDefaultTimeout: jest.fn().mockReturnValue(300),
      frames: jest.fn().mockReturnValue([topLevel]),
      mainFrame: jest.fn(() => {
        throw new Error('Requesting main frame too early!')
      }),
    } as unknown as Page

    const error = (await serviceInternals()
      .waitForActionTarget(page, splitFieldStep)
      .catch((e: unknown) => e)) as Error

    expect(error.constructor.name).toBe('TimeoutError')
    expect(topLevel.waitForSelector).not.toHaveBeenCalled()
  })

  it('does not accept a frame whose URL cannot be read once its element is held', async () => {
    const mainFrame = {} as Frame
    const element = { dispose: jest.fn().mockResolvedValue(undefined) }
    const url = jest.fn().mockReturnValue('https://payments.example.com/card-frame')
    const detaching = {
      url,
      // The element arrives as the frame detaches: its URL is unreadable from then on.
      waitForSelector: jest.fn(async () => {
        url.mockImplementation(() => {
          throw new Error('Frame detached')
        })
        return element
      }),
    } as unknown as Frame
    const page = { getDefaultTimeout: jest.fn().mockReturnValue(300), frames: jest.fn().mockReturnValue([mainFrame, detaching]), mainFrame: jest.fn().mockReturnValue(mainFrame) } as unknown as Page

    const error = (await serviceInternals()
      .waitForActionTarget(page, splitFieldStep)
      .catch((e: unknown) => e)) as Error

    expect(error.constructor.name).toBe('TimeoutError')
    expect(element.dispose).toHaveBeenCalledTimes(1)
  })

  it('still times out with a TimeoutError when frame reads fail while the timeout is described', async () => {
    const mainFrame = {} as Frame
    const unreadable = {
      url: jest.fn(() => {
        throw new Error('Frame detached')
      }),
    } as unknown as Frame
    const frames = jest.fn().mockReturnValue([mainFrame, unreadable])
    const page = { getDefaultTimeout: jest.fn().mockReturnValue(200), frames, mainFrame: jest.fn().mockReturnValue(mainFrame) } as unknown as Page
    // The tree is torn down by the time the timeout is described.
    setTimeout(
      () =>
        frames.mockImplementation(() => {
          throw new Error('Requesting main frame too early!')
        }),
      150,
    )

    const error = (await serviceInternals()
      .waitForActionTarget(page, splitFieldStep)
      .catch((e: unknown) => e)) as Error

    expect(error.constructor.name).toBe('TimeoutError')
    expect(error.message).toContain('Matching frames: none.')
    expect(error.message).toContain('Observed frame URLs: (none)')
  })

  // A matching frame that gives Puppeteer no answer, with a DevTools session
  // whose `send` the test controls.
  function silentFrame(send: jest.Mock | undefined): Frame {
    return {
      url: jest.fn().mockReturnValue('https://payments.example.com/card-frame'),
      waitForSelector: jest.fn((_s: string, options: { signal: AbortSignal }) => new Promise((_r, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted'))))),
      $: jest.fn(() => new Promise(() => undefined)),
      _id: 'FRAME-1',
      ...(send === undefined ? {} : { client: { send, on: jest.fn() } }),
    } as unknown as Frame
  }

  // Chrome answering the direct check with `value` (or `exceptionDetails`).
  const chromeAnswers = (answer: { value?: unknown; exceptionDetails?: object }): jest.Mock =>
    jest.fn(async (method: string) => (method === 'Page.createIsolatedWorld' ? { executionContextId: 7 } : { result: { value: answer.value }, ...(answer.exceptionDetails ? { exceptionDetails: answer.exceptionDetails } : {}) }))

  // The timeout message for a page with this one matching frame, probes bounded at 100 ms.
  async function timeoutMessageFor(frame: Frame): Promise<string> {
    const mainFrame = { url: jest.fn().mockReturnValue('https://shop.example.com/checkout') } as unknown as Frame
    const page = { getDefaultTimeout: jest.fn().mockReturnValue(50), frames: jest.fn().mockReturnValue([mainFrame, frame]), mainFrame: jest.fn().mockReturnValue(mainFrame) } as unknown as Page
    const service = new DetectionService({ frameDiagnosisMs: 100 }) as unknown as DetectionServiceInternals
    const error = (await service.waitForActionTarget(page, splitFieldStep).catch((e: unknown) => e)) as Error
    expect(error.constructor.name).toBe('TimeoutError')
    return error.message
  }

  const ANSWERED = 'Chrome answered within the same 100 ms in which Puppeteer got nothing — most likely Puppeteer’s handle on the frame stopped answering, though a very slow renderer can look the same'

  it('asks Chrome directly, in a fresh isolated world on the frame’s own session, when a frame gives Puppeteer no answer', async () => {
    const send = chromeAnswers({ value: 'visible' })
    const message = await timeoutMessageFor(silentFrame(send))

    expect(message).toContain(`#1 https://payments.example.com/card-frame: no answer within 100 ms; asked directly over DevTools: selector visible; ${ANSWERED}).`)
    expect(send).toHaveBeenCalledWith('Page.createIsolatedWorld', { frameId: 'FRAME-1', worldName: '__pci_frame_diagnosis' })
    expect(send).toHaveBeenCalledWith('Runtime.evaluate', expect.objectContaining({ contextId: 7, returnByValue: true }))
  })

  it.each([
    ['absent', 'selector absent'],
    ['hidden', 'selector present but not visible'],
    ['unsupported', 'the selector uses Puppeteer-only syntax, so its state was not checked'],
  ])('reports Chrome’s %s answer in the fixed wording', async (value, wording) => {
    const message = await timeoutMessageFor(silentFrame(chromeAnswers({ value })))

    expect(message).toContain(`asked directly over DevTools: ${wording}; ${ANSWERED}`)
  })

  it('never puts an answer outside the fixed vocabulary into the message', async () => {
    const message = await timeoutMessageFor(silentFrame(chromeAnswers({ value: '4242 4242 4242 4242' })))

    expect(message).toContain(`asked directly over DevTools: an unexpected answer (not shown); ${ANSWERED}`)
    expect(message).not.toContain('4242')
  })

  it('reports a check that threw in the frame without the exception’s text', async () => {
    const message = await timeoutMessageFor(silentFrame(chromeAnswers({ exceptionDetails: { text: 'Uncaught secret-token-123' } })))

    expect(message).toContain(`asked directly over DevTools: the check threw in the frame; ${ANSWERED}`)
    expect(message).not.toContain('secret-token-123')
  })

  it('says the renderer is not responding when Chrome does not answer either', async () => {
    const message = await timeoutMessageFor(silentFrame(jest.fn(() => new Promise(() => undefined))))

    expect(message).toContain('no answer within 100 ms; asked directly over DevTools: no answer within 100 ms either — the frame’s renderer is not responding')
  })

  it('says the direct check was unavailable for a frame without a DevTools session', async () => {
    const message = await timeoutMessageFor(silentFrame(undefined))

    expect(message).toContain('asked directly over DevTools: unavailable (no DevTools session or frame id for this frame)')
  })

  it('names the error when the direct check fails', async () => {
    const message = await timeoutMessageFor(silentFrame(jest.fn().mockRejectedValue(Object.assign(new Error('Session closed'), { name: 'TargetCloseError' }))))

    expect(message).toContain('asked directly over DevTools: failed (TargetCloseError)')
  })

  it('reports Chrome’s answer only for a frame that gave Puppeteer no answer', async () => {
    const frame = Object.assign(silentFrame(chromeAnswers({ value: 'visible' })), { $: jest.fn().mockResolvedValue(null) })

    const message = await timeoutMessageFor(frame)

    expect(message).toContain('#1 https://payments.example.com/card-frame: selector absent).')
    expect(message).not.toContain('asked directly')
  })

  it('reports a frame that does not answer the timeout probe without waiting on it', async () => {
    const message = await timeoutMessageFor(silentFrame(undefined))

    expect(message).toContain('#1 https://payments.example.com/card-frame: no answer within 100 ms')
  })

  describe('alternative selector chains', () => {
    // A selector whose wait never resolves on its own: it ends only when aborted.
    const neverVisible = (signals: AbortSignal[]) => (_selector: string, options: { signal: AbortSignal }) => {
      signals.push(options.signal)
      return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
    }
    const withAlternatives = (frameUrl?: string): PuppeteerLocatorAction => ({
      description: 'Open the catalogue',
      querySelector: 'a[href$="/shop/catalogue"]',
      alternativeQuerySelectors: ['a[href$="/shop/v2/catalogue"]'],
      ...(frameUrl === undefined ? {} : { frameUrl }),
      action: { type: 'navigate', waitForNavigation: true },
      delay: 0,
    })

    it('waits for every chain at once on the page and reports the one that became visible, not the first in the list', async () => {
      const signals: AbortSignal[] = []
      const element = { dispose: jest.fn().mockResolvedValue(undefined) }
      const waitForSelector = jest.fn((selector: string, options: { signal: AbortSignal; visible: boolean }) => {
        // The waitFor chain only ever matches a hidden element; the alternative is visible.
        if (selector === 'a[href$="/shop/catalogue"]') return neverVisible(signals)(selector, options)
        return new Promise((resolve) => setTimeout(() => resolve(element), 100))
      })
      const page = { getDefaultTimeout: jest.fn().mockReturnValue(5000), waitForSelector } as unknown as Page

      await expect(serviceInternals().waitForActionTarget(page, withAlternatives())).resolves.toEqual({ context: page, querySelector: 'a[href$="/shop/v2/catalogue"]' })
      expect(waitForSelector).toHaveBeenCalledWith('a[href$="/shop/catalogue"]', expect.objectContaining({ visible: true }))
      expect(waitForSelector).toHaveBeenCalledWith('a[href$="/shop/v2/catalogue"]', expect.objectContaining({ visible: true }))
      // The losing wait was let go once the alternative won.
      expect(signals[0]!.aborted).toBe(true)
    })

    it('times out naming every chain when none becomes visible on the page', async () => {
      const page = { getDefaultTimeout: jest.fn().mockReturnValue(5000), waitForSelector: jest.fn().mockRejectedValue(Object.assign(new Error('timeout'), { name: 'TimeoutError' })) } as unknown as Page

      const error = (await serviceInternals()
        .waitForActionTarget(page, withAlternatives(), 50)
        .catch((e: unknown) => e)) as Error

      expect(error.constructor.name).toBe('TimeoutError')
      expect(error.message).toBe('Timed out waiting for any of the selectors \'a[href$="/shop/catalogue"]\' | \'a[href$="/shop/v2/catalogue"]\'.')
    })

    it('waits for every chain in each matching frame and reports the frame and chain that matched', async () => {
      const signals: AbortSignal[] = []
      const mainFrame = {} as Frame
      const element = { dispose: jest.fn() }
      const frame = {
        url: jest.fn().mockReturnValue('https://payments.example.com/card-frame'),
        waitForSelector: jest.fn((selector: string, options: { signal: AbortSignal }) =>
          selector === 'a[href$="/shop/catalogue"]' ? neverVisible(signals)(selector, options) : new Promise((resolve) => setTimeout(() => resolve(element), 100)),
        ),
      } as unknown as Frame
      const page = { getDefaultTimeout: jest.fn().mockReturnValue(5000), frames: jest.fn().mockReturnValue([mainFrame, frame]), mainFrame: jest.fn().mockReturnValue(mainFrame) } as unknown as Page

      await expect(serviceInternals().waitForActionTarget(page, withAlternatives('^https://payments\\.example\\.com/card-frame$'))).resolves.toEqual({ context: frame, element, querySelector: 'a[href$="/shop/v2/catalogue"]' })
      expect(signals[0]!.aborted).toBe(true)
    })

    it('waits for a chain in a frame again once the frame is back on the pattern, while a sibling chain is still waiting', async () => {
      const signals: AbortSignal[] = []
      const mainFrame = {} as Frame
      const offPattern = { dispose: jest.fn().mockResolvedValue(undefined) }
      const onPattern = { dispose: jest.fn() }
      const url = jest.fn().mockReturnValue('https://payments.example.com/card-frame')
      let catalogueCalls = 0
      const frame = {
        url,
        waitForSelector: jest.fn(async (selector: string, options: { signal: AbortSignal }) => {
          if (selector === 'a[href$="/shop/v2/catalogue"]') return neverVisible(signals)(selector, options)
          // First match lands while the frame is elsewhere; it comes back 250 ms later.
          if (catalogueCalls++ === 0) {
            url.mockReturnValue('https://attacker.example.org/card-frame')
            setTimeout(() => url.mockReturnValue('https://payments.example.com/card-frame'), 250)
            return offPattern
          }
          return onPattern
        }),
      } as unknown as Frame
      const page = { getDefaultTimeout: jest.fn().mockReturnValue(5000), frames: jest.fn().mockReturnValue([mainFrame, frame]), mainFrame: jest.fn().mockReturnValue(mainFrame) } as unknown as Page

      await expect(serviceInternals().waitForActionTarget(page, withAlternatives('^https://payments\\.example\\.com/card-frame$'))).resolves.toEqual({ context: frame, element: onPattern, querySelector: 'a[href$="/shop/catalogue"]' })
      expect(offPattern.dispose).toHaveBeenCalledTimes(1)
    })

    // The shape Puppeteer 25 rejects a selector wait with when something other
    // than a timeout or an abort went wrong: the real error two causes deep.
    const puppeteerWaitFailure = (selector: string, cause: Error): Error => new Error(`Waiting for selector \`${selector}\` failed`, { cause: new Error('Waiting failed', { cause }) })

    it('still times out when every chain on the page fails for another reason, naming the real cause', async () => {
      const closed = Object.assign(new Error('Session closed. Most likely the page has been closed.'), { name: 'TargetCloseError' })
      const page = { getDefaultTimeout: jest.fn().mockReturnValue(5000), waitForSelector: jest.fn((selector: string) => Promise.reject(puppeteerWaitFailure(selector, closed))) } as unknown as Page

      const error = (await serviceInternals()
        .waitForActionTarget(page, withAlternatives())
        .catch((e: unknown) => e)) as Error

      // A timeout, so whole-workflow recovery still retries it in a fresh context.
      expect(error.constructor.name).toBe('TimeoutError')
      // One period, not the doubled one a cause ending in its own would give.
      expect(error.message).toContain(' A wait in this step also failed with TargetCloseError: Session closed. Most likely the page has been closed; it was retried.')
    })

    it('names a cause from one chain even when the other chain on the page merely timed out', async () => {
      const closed = Object.assign(new Error('Target closed'), { name: 'TargetCloseError' })
      const timedOut = Object.assign(new Error('Waiting for selector `x` failed'), { name: 'TimeoutError' })
      const page = {
        getDefaultTimeout: jest.fn().mockReturnValue(5000),
        // The first chain failed for a real reason; the last one only timed out.
        waitForSelector: jest.fn((selector: string) => Promise.reject(selector === 'a[href$="/shop/catalogue"]' ? puppeteerWaitFailure(selector, closed) : timedOut)),
      } as unknown as Page

      const error = (await serviceInternals()
        .waitForActionTarget(page, withAlternatives())
        .catch((e: unknown) => e)) as Error

      expect(error.message).toContain('A wait in this step also failed with TargetCloseError: Target closed; it was retried.')
    })

    it('keeps an earlier framed failure in the note when later retries only time out, ahead of the per-frame detail', async () => {
      const mainFrame = { url: jest.fn().mockReturnValue('https://shop.example.com/checkout') } as unknown as Frame
      const closed = Object.assign(new Error('Target closed'), { name: 'TargetCloseError' })
      const timedOut = Object.assign(new Error('Waiting for selector `x` failed'), { name: 'TimeoutError' })
      let calls = 0
      const frame = {
        url: jest.fn().mockReturnValue('https://payments.example.com/card-frame'),
        waitForSelector: jest.fn((selector: string) => Promise.reject(calls++ === 0 ? puppeteerWaitFailure(selector, closed) : timedOut)),
        $: jest.fn().mockResolvedValue(null),
      } as unknown as Frame
      const page = { getDefaultTimeout: jest.fn().mockReturnValue(400), frames: jest.fn().mockReturnValue([mainFrame, frame]), mainFrame: jest.fn().mockReturnValue(mainFrame) } as unknown as Page

      const error = (await serviceInternals()
        .waitForActionTarget(page, withAlternatives('^https://payments\\.example\\.com/card-frame$'))
        .catch((e: unknown) => e)) as Error

      expect(error.message).toContain('A wait in this step also failed with TargetCloseError: Target closed; it was retried.')
      expect(error.message.indexOf('it was retried')).toBeLessThan(error.message.indexOf('Matching frames:'))
    })

    it('keeps waiting in a still-attached frame whose session closed under the wait, and finds the field', async () => {
      const mainFrame = {} as Frame
      const element = { dispose: jest.fn() }
      const closed = Object.assign(new Error('Target closed'), { name: 'TargetCloseError' })
      let calls = 0
      const frame = {
        url: jest.fn().mockReturnValue('https://payments.example.com/card-frame'),
        detached: false,
        // The frame changes process: the first wait dies with its old session, the next one finds the field.
        waitForSelector: jest.fn((selector: string) => (calls++ === 0 ? Promise.reject(puppeteerWaitFailure(selector, closed)) : Promise.resolve(element))),
      } as unknown as Frame
      const page = { getDefaultTimeout: jest.fn().mockReturnValue(5000), frames: jest.fn().mockReturnValue([mainFrame, frame]), mainFrame: jest.fn().mockReturnValue(mainFrame) } as unknown as Page
      const step: PuppeteerLocatorAction = { ...withAlternatives('^https://payments\\.example\\.com/card-frame$'), alternativeQuerySelectors: undefined }

      await expect(serviceInternals().waitForActionTarget(page, step)).resolves.toEqual({ context: frame, element })
    })

    it('keeps retrying a framed chain that fails for another reason, and names the cause when the step times out', async () => {
      const mainFrame = { url: jest.fn().mockReturnValue('https://shop.example.com/checkout') } as unknown as Frame
      // A protocol failure, which Puppeteer passes on wrapped (an unparseable
      // selector never gets here: Puppeteer 25 polls it until a plain timeout).
      const invalid = Object.assign(new Error('Protocol error (Runtime.callFunctionOn): Target crashed'), { name: 'ProtocolError' })
      const frame = {
        url: jest.fn().mockReturnValue('https://payments.example.com/card-frame'),
        waitForSelector: jest.fn((selector: string) => Promise.reject(puppeteerWaitFailure(selector, invalid))),
        $: jest.fn().mockResolvedValue(null),
      } as unknown as Frame
      const page = { getDefaultTimeout: jest.fn().mockReturnValue(400), frames: jest.fn().mockReturnValue([mainFrame, frame]), mainFrame: jest.fn().mockReturnValue(mainFrame) } as unknown as Page

      const error = (await serviceInternals()
        .waitForActionTarget(page, withAlternatives('^https://payments\\.example\\.com/card-frame$'))
        .catch((e: unknown) => e)) as Error

      expect(error.constructor.name).toBe('TimeoutError')
      expect(error.message).toContain('A wait in this step also failed with ProtocolError: Protocol error (Runtime.callFunctionOn): Target crashed; it was retried.')
      // Never classified and dropped: every rescan waited in it again.
      expect((frame.waitForSelector as jest.Mock).mock.calls.length).toBeGreaterThan(2)
    })

    it('describes each chain on its own when a framed step with alternatives times out', async () => {
      const mainFrame = { url: jest.fn().mockReturnValue('https://shop.example.com/checkout') } as unknown as Frame
      const frame = {
        url: jest.fn().mockReturnValue('https://payments.example.com/card-frame'),
        waitForSelector: jest.fn((_s: string, options: { signal: AbortSignal }) => new Promise((_r, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted'))))),
        $: jest.fn(async (selector: string) => (selector === 'a[href$="/shop/catalogue"]' ? null : { isVisible: jest.fn().mockResolvedValue(false), dispose: jest.fn().mockResolvedValue(undefined) })),
      } as unknown as Frame
      const page = { getDefaultTimeout: jest.fn().mockReturnValue(50), frames: jest.fn().mockReturnValue([mainFrame, frame]), mainFrame: jest.fn().mockReturnValue(mainFrame) } as unknown as Page

      const error = (await serviceInternals()
        .waitForActionTarget(page, withAlternatives('^https://payments\\.example\\.com/card-frame$'))
        .catch((e: unknown) => e)) as Error

      expect(error.message).toContain('#1 https://payments.example.com/card-frame: [a[href$="/shop/catalogue"]] selector absent / [a[href$="/shop/v2/catalogue"]] selector present but not visible')
    })

    it('keeps the single-chain path exactly as before', async () => {
      const wait = jest.fn().mockResolvedValue(undefined)
      const page = { getDefaultTimeout: jest.fn().mockReturnValue(5000), locator: jest.fn().mockReturnValue({ setTimeout: jest.fn().mockReturnValue({ wait }) }) } as unknown as Page
      const step: PuppeteerLocatorAction = { description: 'Open', querySelector: 'a[href$="/shop/catalogue"]', action: { type: 'navigate', waitForNavigation: true }, delay: 0 }

      await expect(serviceInternals().waitForActionTarget(page, step)).resolves.toEqual({ context: page })
      expect(page.locator).toHaveBeenCalledWith('a[href$="/shop/catalogue"]')
    })
  })

  it('rechecks the frame origin after acquiring its element handle', async () => {
    const mainFrame = {} as Frame
    const replacedElement = {
      dispose: jest.fn().mockResolvedValue(undefined),
    }
    const stableElement = {
      dispose: jest.fn().mockResolvedValue(undefined),
    }
    const replacedFrame = {
      url: jest.fn().mockReturnValueOnce('https://payments.example.com/card-frame').mockReturnValue('https://attacker.example.org/card-frame'),
      waitForSelector: jest.fn().mockResolvedValue(replacedElement),
    } as unknown as Frame
    const stableFrame = {
      url: jest.fn().mockReturnValue('https://payments.example.com/card-frame'),
      waitForSelector: jest.fn().mockResolvedValue(stableElement),
    } as unknown as Frame
    const page = {
      getDefaultTimeout: jest.fn().mockReturnValue(1000),
      frames: jest.fn().mockReturnValue([mainFrame, replacedFrame, stableFrame]),
      mainFrame: jest.fn().mockReturnValue(mainFrame),
    } as unknown as Page
    const step: PuppeteerLocatorAction = {
      description: 'Enter card number',
      querySelector: 'input[name="cardnumber"]',
      frameUrl: '^https://payments\\.example\\.com/',
      action: { type: 'input', value: 'test value' },
      delay: 0,
    }

    await expect(serviceInternals().waitForActionTarget(page, step)).resolves.toEqual({ context: stableFrame, element: stableElement })
    expect(replacedElement.dispose).toHaveBeenCalledTimes(1)
  })

  it('does not include opaque frame payloads in timeout diagnostics', () => {
    expect(serviceInternals().redactFrameUrl('data:text/html,<p>secret</p>')).toBe('data:<redacted>')
  })
})

describe('DetectionService TOTP step', () => {
  afterEach(() => jest.restoreAllMocks())

  // 2 s into a 30 s window, so the safety-margin wait never fires on the first code.
  const WINDOW_START = 30_000 * 56_666_667
  const SEED = 'JBSWY3DPEHPK3PXP'
  const autoSubmitting: PuppeteerLocatorAction = { description: 'Enter the one-time code', querySelector: '[data-testid="otp-input"]', action: { type: 'totp', seedRef: 'checkout', autoSubmits: true }, delay: 0 }

  // A clock the service's sleep advances, a code field whose acceptance the
  // test scripts, the field as looked up again after the wait, and every code
  // typed into either.
  function setUp(
    acceptance: Array<'accepted' | 'rejected' | 'detached'>,
    options: { step?: PuppeteerLocatorAction; fieldAfterWait?: 'visible' | 'hidden' | 'gone' | 'wrapper-without-input'; frameUrlAfterWait?: string; frameUrlDuringLookup?: string } = {},
  ) {
    let now = WINDOW_START + 2_000
    jest.spyOn(Date, 'now').mockImplementation(() => now)
    const service = new DetectionService({ totpSeeds: new Map([['checkout', SEED]]) })
    let frameUrl = 'https://auth.example.com/verify'
    jest.spyOn(service as unknown as { sleep(ms: number): Promise<void> }, 'sleep').mockImplementation(async (ms: number) => {
      now += ms
      if (options.frameUrlAfterWait !== undefined) frameUrl = options.frameUrlAfterWait
    })
    const typed: string[] = []
    const pinned = { evaluate: jest.fn().mockResolvedValue(undefined), type: jest.fn(async (code: string) => void typed.push(code)), dispose: jest.fn().mockResolvedValue(undefined) }
    // The input the retype types into: the field itself, or the input inside a wrapper.
    const input = { evaluate: jest.fn().mockResolvedValue(undefined), type: jest.fn(async (code: string) => void typed.push(code)), dispose: jest.fn().mockResolvedValue(undefined) }
    const fresh = {
      isVisible: jest.fn().mockResolvedValue(options.fieldAfterWait !== 'hidden'),
      evaluateHandle: jest.fn(async () => ({ asElement: () => (options.fieldAfterWait === 'wrapper-without-input' ? null : input), dispose: jest.fn().mockResolvedValue(undefined) })),
      dispose: jest.fn().mockResolvedValue(undefined),
    }
    let check = 0
    const context = {
      url: jest.fn(() => frameUrl),
      waitForSelector: jest.fn(async () => {
        const outcome = acceptance[Math.min(check++, acceptance.length - 1)]
        if (outcome === 'rejected') throw Object.assign(new Error('Waiting for selector failed'), { name: 'TimeoutError' })
        if (outcome === 'detached') throw new Error('Frame detached')
        return null
      }),
      $: jest.fn(async () => {
        if (options.frameUrlDuringLookup !== undefined) frameUrl = options.frameUrlDuringLookup
        return options.fieldAfterWait === 'gone' ? null : fresh
      }),
    }
    const log = jest.fn()
    const run = () =>
      (service as unknown as DetectionServiceInternals).executeAction(
        {} as Page,
        { context: context as unknown as Frame, element: pinned as unknown as ElementHandle<Element> },
        options.step ?? autoSubmitting,
        { logger: { log } } as unknown as Target,
        browser,
      )
    return { run, typed, context, log, fresh, input, now: () => now }
  }

  it('types one code and does not wait on the page when the page does not submit it by itself', async () => {
    const { run, typed, context } = setUp(['rejected'], { step: { ...autoSubmitting, action: { type: 'totp', seedRef: 'checkout' } } })
    await run()
    expect(typed).toHaveLength(1)
    expect(context.waitForSelector).not.toHaveBeenCalled()
  })

  it('types one code and moves on when the page takes it', async () => {
    const { run, typed, log } = setUp(['accepted'])
    await run()
    expect(typed).toHaveLength(1)
    expect(log).not.toHaveBeenCalled()
  })

  it('types the next window’s code into the field as it is now when the field is still showing after the first', async () => {
    const { run, typed, log, now, input, context } = setUp(['rejected', 'accepted'])
    await run()
    expect(typed).toHaveLength(2)
    // A different code: the next window's, typed after the window turned over,
    // into the field looked up again rather than the handle pinned before the wait.
    expect(typed[1]).not.toBe(typed[0])
    expect(now()).toBeGreaterThanOrEqual(WINDOW_START + 30_000)
    expect(context.$).toHaveBeenCalledWith('[data-testid="otp-input"]')
    expect(input.type).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Typing the next window's code"))
  })

  it('stops after three codes without throwing, so the next step reports what the page shows', async () => {
    const { run, typed, log } = setUp(['rejected'])
    await expect(run()).resolves.toBeUndefined()
    expect(typed).toHaveLength(3)
    expect(new Set(typed).size).toBe(3)
    expect(log).toHaveBeenLastCalledWith(expect.stringContaining('still not accepted after 3 codes'))
  })

  it('counts the field going away for any other reason (a detached frame) as accepted, and never retypes', async () => {
    const { run, typed } = setUp(['detached'])
    await run()
    expect(typed).toHaveLength(1)
  })

  const FIELD_GONE = 'The code field went away during the wait (most likely the earlier code was accepted late), or left its trusted frame; not typing another code.'

  it('types nothing more when the field has gone by the time the next window comes', async () => {
    const { run, typed, log } = setUp(['rejected'], { fieldAfterWait: 'gone' })
    await run()
    expect(typed).toHaveLength(1)
    // Says why it stopped, after the line announcing another code.
    expect(log).toHaveBeenLastCalledWith(FIELD_GONE)
  })

  it('types nothing more when the field is still in the page but hidden by the time the next window comes', async () => {
    const { run, typed, fresh, log } = setUp(['rejected'], { fieldAfterWait: 'hidden' })
    await run()
    expect(typed).toHaveLength(1)
    expect(fresh.dispose).toHaveBeenCalled()
    expect(log).toHaveBeenLastCalledWith(FIELD_GONE)
  })

  it('types nothing more into a framed field whose frame left its trusted URL during the wait', async () => {
    const framed = { ...autoSubmitting, frameUrl: '^https://auth\\.example\\.com/verify$' }
    const { run, typed, context, log } = setUp(['rejected'], { step: framed, frameUrlAfterWait: 'https://elsewhere.example.org/verify' })
    await run()
    expect(typed).toHaveLength(1)
    expect(context.$).not.toHaveBeenCalled()
    expect(log).toHaveBeenLastCalledWith(FIELD_GONE)
  })

  const framed = { ...autoSubmitting, frameUrl: '^https://auth\\.example\\.com/verify$' }

  it('retypes into a framed field whose frame still matches its trusted URL', async () => {
    const { run, typed } = setUp(['rejected', 'accepted'], { step: framed })
    await run()
    expect(typed).toHaveLength(2)
  })

  it('types nothing more when the frame leaves its trusted URL while the field is being looked up', async () => {
    const { run, typed, fresh, log } = setUp(['rejected'], { step: framed, frameUrlDuringLookup: 'https://elsewhere.example.org/verify' })
    await run()
    expect(typed).toHaveLength(1)
    expect(fresh.dispose).toHaveBeenCalled()
    expect(log).toHaveBeenLastCalledWith(FIELD_GONE)
  })

  it('gives up cleanly, without throwing, on a field that is a wrapper with no input inside', async () => {
    const { run, typed, log } = setUp(['rejected'], { fieldAfterWait: 'wrapper-without-input' })
    await expect(run()).resolves.toBeUndefined()
    expect(typed).toHaveLength(1)
    expect(log).toHaveBeenLastCalledWith('The code field has no input inside it to type into; not typing another code.')
  })

  it('waits for the field to be hidden, for a bounded time', async () => {
    const { run, context } = setUp(['accepted'])
    await run()
    expect(context.waitForSelector).toHaveBeenCalledWith('[data-testid="otp-input"]', { hidden: true, timeout: 10_000 })
  })
})

describe('DetectionService payment page scope', () => {
  afterEach(() => jest.restoreAllMocks())

  type DocumentState = { loader: string | Error }

  // A DevTools session whose current top-level document is whatever the test says.
  function fakeSession(state: DocumentState) {
    return {
      on: jest.fn(),
      send: jest.fn(async (method: string) => {
        if (method !== 'Page.getFrameTree') return {}
        if (state.loader instanceof Error) throw state.loader
        return { frameTree: { frame: { id: 'main', loaderId: state.loader } } }
      }),
    }
  }

  function run(
    steps: object[],
    state: DocumentState,
    options: {
      attachFails?: boolean
      onAction?: (index: number) => void
      targetPresent?: () => boolean
      recover?: (stepIndex: number) => string | undefined
      unreadableAtRecovery?: boolean
      hooks?: { initialNavigation?: unknown; initialTarget?: unknown }
    } = {},
  ): Promise<DetectionSummary> {
    const page = {
      $: jest.fn(async () => ((options.targetPresent ?? (() => true))() ? {} : null)),
      setDefaultTimeout: jest.fn(),
      setCacheEnabled: jest.fn().mockResolvedValue(undefined),
      setDefaultNavigationTimeout: jest.fn(),
      evaluateOnNewDocument: jest.fn().mockResolvedValue(undefined),
      on: jest.fn().mockReturnThis(),
      url: jest.fn().mockReturnValue('https://book.example.test/venue'),
      mainFrame: jest.fn().mockReturnValue({ _id: 'main' }),
      createCDPSession: options.attachFails ? jest.fn().mockRejectedValue(new Error('no session')) : jest.fn().mockResolvedValue(fakeSession(state)),
    } as unknown as Page
    const context = { newPage: jest.fn().mockResolvedValue(page), close: jest.fn().mockResolvedValue(undefined) }
    const workflowBrowser = { createBrowserContext: jest.fn().mockResolvedValue(context) } as unknown as Browser
    const workflowTarget = {
      url: 'https://book.example.test/venue',
      workflowId: 'default',
      workflow: { definition: { steps } },
      logger: { log: jest.fn(), error: jest.fn() },
    } as unknown as Target

    const service = serviceInternals() as DetectionServiceInternals & { getInlineScriptsSettled: () => Promise<unknown> }
    service.applyRealisticUserAgent = jest.fn().mockResolvedValue(undefined)
    service.navigateToTarget = jest.fn().mockImplementation(async (...args: unknown[]) => {
      if (options.hooks) options.hooks.initialNavigation = args[4]
    })
    service.waitForInitialActionTarget = jest.fn().mockImplementation(async (...args: unknown[]) => {
      if (options.hooks) options.hooks.initialTarget = args[5]
      return { context: page }
    })
    let stepIndex = 0
    // Simulate the monitor's reload recovery when the test asks for it: call
    // the hook, then commit the replacement document.
    service.waitForRecoverableActionTarget = jest.fn().mockImplementation(async (_page: Page, _step: unknown, _target: unknown, onRecovery?: () => Promise<void>) => {
      stepIndex += 1
      const replacement = options.recover?.(stepIndex)
      if (replacement !== undefined) {
        if (options.unreadableAtRecovery) state.loader = new Error('target closed')
        await onRecovery?.()
        state.loader = replacement
      }
      return { context: page }
    })
    service.getInlineScriptsSettled = jest.fn().mockResolvedValue({ inlineScripts: [], insertions: [] })
    let action = 0
    service.executeAction = jest.fn().mockImplementation(async () => options.onAction?.(action++))

    return service.detectAttempt(workflowBrowser, workflowTarget)
  }

  const click = (description: string, extra: object = {}) => ({ description, waitFor: [{ type: 'button', identifier: description }], action: { type: 'click' }, ...extra })

  it("records the document in which the marked step's target was found, before its action navigates away", async () => {
    const state: DocumentState = { loader: 'L-booking' }
    const navigations = ['L-checkout', 'L-confirmation']
    const summary = await run([click('Continue'), click('Pay', { paymentPage: true })], state, { onAction: (index) => (state.loader = navigations[index]!) })

    expect(summary.paymentScope).toEqual(expect.objectContaining({ declared: true, paymentDocuments: ['L-checkout'] }))
  })

  it('keeps the whole run in scope when the payment document cannot be read', async () => {
    const state: DocumentState = { loader: 'L-booking' }
    const summary = await run([click('Continue'), click('Pay', { paymentPage: true })], state, { onAction: (index) => index === 0 && (state.loader = new Error('target closed')) })

    expect(summary.paymentScope).toEqual(expect.objectContaining({ declared: true, paymentDocuments: [] }))
  })

  it('keeps the whole run in scope when document attribution cannot attach', async () => {
    const summary = await run([click('Pay', { paymentPage: true })], { loader: 'L-checkout' }, { attachFails: true })

    expect(summary.paymentScope).toEqual(expect.objectContaining({ declared: true, paymentDocuments: [] }))
    expect(summary.headerSummary.documents).toBeUndefined()
  })

  it('declares nothing when no step is marked', async () => {
    const summary = await run([click('Continue')], { loader: 'L-booking' })

    expect(summary.paymentScope).toEqual(expect.objectContaining({ declared: false, paymentDocuments: [] }))
  })

  // The target was found a moment ago; a navigation committing before the
  // document is read must not mark the next page as the payment page.
  it('treats the payment page as unresolved when the document changes while it is being read', async () => {
    const state: DocumentState = { loader: 'L-checkout' }
    let reads = 0
    const summary = await run([click('Pay', { paymentPage: true })], state, {
      targetPresent: () => {
        reads += 1
        state.loader = 'L-next'
        return true
      },
    })
    expect(reads).toBe(1)
    expect(summary.paymentScope).toEqual(expect.objectContaining({ declared: true, paymentDocuments: [] }))
  })

  it('treats the payment page as unresolved when its target is gone by the time the document is read', async () => {
    const summary = await run([click('Pay', { paymentPage: true })], { loader: 'L-checkout' }, { targetPresent: () => false })
    expect(summary.paymentScope).toEqual(expect.objectContaining({ declared: true, paymentDocuments: [] }))
  })

  it("keeps a document the monitor's recovery replaced during a payment step in scope", async () => {
    const state: DocumentState = { loader: 'L-booking' }
    const summary = await run([click('Continue'), click('Pay', { paymentPage: true })], state, {
      onAction: (index) => index === 0 && (state.loader = 'L-checkout-failed'),
      recover: (stepIndex) => (stepIndex === 1 ? 'L-checkout' : undefined),
    })
    expect(summary.paymentScope).toEqual(expect.objectContaining({ paymentDocuments: ['L-checkout'], recoveryReplaced: ['L-checkout-failed'] }))
  })

  // Recorded on every step: whether the failed render stays in scope is decided
  // by what replaced it (outsidePaymentDocuments rule 3), not by step index.
  it('records a document recovery replaced before the marked step too', async () => {
    const state: DocumentState = { loader: 'L-booking' }
    const summary = await run([click('Continue'), click('More'), click('Pay', { paymentPage: true })], state, {
      onAction: (index) => index === 0 && (state.loader = 'L-upsell-failed'),
      recover: (stepIndex) => (stepIndex === 1 ? 'L-upsell' : undefined),
    })
    expect(summary.paymentScope!.recoveryReplaced).toEqual(['L-upsell-failed'])
  })

  it('abandons scoping when recovery cannot read the document it replaces', async () => {
    const state: DocumentState = { loader: 'L-booking' }
    const summary = await run([click('Continue'), click('Pay', { paymentPage: true })], state, {
      onAction: (index) => index === 0 && (state.loader = 'L-checkout-failed'),
      recover: (stepIndex) => (stepIndex === 1 ? 'L-checkout' : undefined),
      unreadableAtRecovery: true,
    })
    expect(summary.paymentScope).toEqual(expect.objectContaining({ declared: true, paymentDocuments: [] }))
  })

  it('passes the recovery hook to the initial navigation and the first step when a payment page is declared', async () => {
    const hooks: { initialNavigation?: unknown; initialTarget?: unknown } = {}
    await run([click('Pay', { paymentPage: true })], { loader: 'L-checkout' }, { hooks })
    expect(hooks.initialNavigation).toEqual(expect.any(Function))
    expect(hooks.initialTarget).toBe(hooks.initialNavigation)
  })

  it('passes no recovery hook when no payment page is declared', async () => {
    const hooks: { initialNavigation?: unknown; initialTarget?: unknown } = { initialNavigation: 'unset', initialTarget: 'unset' }
    await run([click('Continue')], { loader: 'L-booking' }, { hooks })
    expect(hooks.initialNavigation).toBeUndefined()
    expect(hooks.initialTarget).toBeUndefined()
  })

  // Scoping to the documents that did resolve would push the unresolved
  // payment page's scripts outside scope: the whole run must stay in.
  it('abandons scoping when one of two marked steps cannot read its document', async () => {
    const state: DocumentState = { loader: 'L-checkout' }
    const summary = await run([click('Card', { paymentPage: true }), click('Pay', { paymentPage: true })], state, { onAction: (index) => index === 0 && (state.loader = new Error('target closed')) })

    expect(summary.paymentScope).toEqual(expect.objectContaining({ declared: true, paymentDocuments: [] }))
  })
})

describe('DetectionService inline script attribution', () => {
  type Internals = {
    detectNewInlineScripts(page: Page, existing: unknown[], tracker?: unknown): Promise<{ hash: { value: string }; document?: string }[]>
    getInlineScriptsSettled: () => Promise<unknown>
  }
  const inline = (hash: string) => ({ source: { type: 'inline', id: `inline_script/${hash}`, content: hash }, hash: { value: hash } })
  // Each read of the current document returns the next value in turn: before the scan, then after it.
  const tracker = (...reads: (string | undefined)[]) => ({ currentDocument: jest.fn(async () => reads.shift()) })

  function service(scanned: unknown[]): Internals {
    const internals = new DetectionService() as unknown as Internals
    internals.getInlineScriptsSettled = jest.fn().mockResolvedValue({ inlineScripts: scanned, insertions: [] })
    return internals
  }

  it('attributes a scan to its document when no navigation happened during it', async () => {
    const found = await service([inline('a')]).detectNewInlineScripts({} as Page, [], tracker('L1', 'L1'))
    expect(found.map((s) => s.document)).toEqual(['L1'])
  })

  // A navigation mid-scan means the scripts could belong to either page:
  // leaving them unattributed keeps them in payment scope.
  it('leaves a scan unattributed when the document changed during it', async () => {
    const found = await service([inline('a')]).detectNewInlineScripts({} as Page, [], tracker('L1', 'L2'))
    expect(found[0]).not.toHaveProperty('document')
  })

  it('keeps the payment page copy of an inline script an earlier page already ran', async () => {
    const found = await service([inline('a')]).detectNewInlineScripts({} as Page, [{ ...inline('a'), document: 'L1' }], tracker('L2', 'L2'))
    expect(found.map((s) => s.document)).toEqual(['L2'])
  })

  it('still drops a script already captured from the same document', async () => {
    const found = await service([inline('a')]).detectNewInlineScripts({} as Page, [{ ...inline('a'), document: 'L2' }], tracker('L2', 'L2'))
    expect(found).toEqual([])
  })
})

describe('DetectionService recovery reports the document it replaces', () => {
  type RecoveryInternals = {
    waitForActionTarget: jest.Mock
    waitForRecoverableActionTarget(page: Page, step: PuppeteerLocatorAction, target: Target, onRecovery?: () => Promise<void>): Promise<unknown>
    waitForInitialActionTarget(page: Page, step: PuppeteerLocatorAction, navigationUrl: string, target: Target, deadline?: number, onRecovery?: () => Promise<void>): Promise<unknown>
    navigateToTarget: jest.Mock
  }
  const timeout = () => Object.assign(new Error('target did not render'), { name: 'TimeoutError' })
  const logger = { log: jest.fn(), error: jest.fn() }

  it('calls the hook before the reload-on-missing-target navigation', async () => {
    const events: string[] = []
    const page = { url: () => 'https://pay.example.test/checkout', getDefaultTimeout: () => 1000, goto: jest.fn(async () => events.push('goto')) } as unknown as Page
    const service = new DetectionService() as unknown as RecoveryInternals
    service.waitForActionTarget = jest.fn().mockRejectedValueOnce(timeout()).mockResolvedValueOnce({ context: page })
    const step = { querySelector: 'input', frameUrl: '^https://pay\\.example\\.test/frame$', reloadOnMissingTarget: true } as unknown as PuppeteerLocatorAction

    await service.waitForRecoverableActionTarget(page, step, { logger } as unknown as Target, async () => void events.push('hook'))

    expect(events).toEqual(['hook', 'goto'])
  })

  it('calls the hook before each retry of a transient initial navigation failure', async () => {
    const events: string[] = []
    const goto = jest
      .fn()
      .mockImplementationOnce(async () => {
        events.push('goto-1')
        throw new Error('net::ERR_NETWORK_CHANGED')
      })
      .mockImplementationOnce(async () => void events.push('goto-2'))
    const service = new DetectionService() as unknown as { navigateToTarget(...args: unknown[]): Promise<void>; sleep: jest.Mock }
    service.sleep = jest.fn().mockResolvedValue(undefined)

    await service.navigateToTarget({ goto } as unknown as Page, 'https://pay.example.test/start', { logger } as unknown as Target, Date.now() + 60_000, async () => void events.push('hook'))

    expect(events).toEqual(['goto-1', 'hook', 'goto-2'])
  })

  it('calls the hook before the initial step reloads the start URL', async () => {
    const events: string[] = []
    const page = { getDefaultTimeout: () => 1000 } as unknown as Page
    const service = new DetectionService() as unknown as RecoveryInternals
    service.waitForActionTarget = jest.fn().mockRejectedValueOnce(timeout()).mockResolvedValueOnce({ context: page })
    service.navigateToTarget = jest.fn(async () => void events.push('reload'))
    const hook = async () => void events.push('hook')

    await service.waitForInitialActionTarget(page, { querySelector: 'button' } as unknown as PuppeteerLocatorAction, 'https://pay.example.test/start', { logger } as unknown as Target, Date.now() + 60_000, hook)

    expect(events).toEqual(['hook', 'reload'])
    // ...and forwards it, so the reload's own retries are covered too.
    expect(service.navigateToTarget.mock.calls[0]![4]).toBe(hook)
  })
})

describe('DetectionService resolvePaymentDocument', () => {
  type Internals = { resolvePaymentDocument(page: Page, step: PuppeteerLocatorAction, actionTarget: { context: unknown; element?: unknown }, tracker?: unknown): Promise<string | undefined> }
  const steady = { currentDocument: jest.fn(async () => 'L-checkout') }
  const step = { querySelector: 'input' } as unknown as PuppeteerLocatorAction
  const resolve = (actionTarget: { context: unknown; element?: unknown }) => (new DetectionService() as unknown as Internals).resolvePaymentDocument({ $: async () => ({}) } as unknown as Page, step, actionTarget, steady)

  // A framed step keeps the element the wait found: it must still be attached,
  // or a navigation may have replaced its document since.
  it('accepts a framed target whose found element is still attached', async () => {
    expect(await resolve({ context: {}, element: { evaluate: async () => true } })).toBe('L-checkout')
  })

  it('rejects a framed target whose found element has been detached', async () => {
    expect(await resolve({ context: {}, element: { evaluate: async () => false } })).toBeUndefined()
  })

  it('rejects a framed target whose element can no longer be evaluated', async () => {
    expect(await resolve({ context: {}, element: { evaluate: async () => Promise.reject(new Error('Execution context was destroyed')) } })).toBeUndefined()
  })
})

// Out-of-process iframes run behind their own DevTools session, which the
// page-level retention does not reach; real-Chrome proof is in
// test/integration/unread-scripts.test.ts.
describe('DetectionService response-body retention in out-of-process iframes', () => {
  const session = (sent: string[] = [], fail = false) => ({
    on: jest.fn(),
    send: jest.fn(async (method: string) => {
      if (fail) throw new Error('Target closed')
      sent.push(method)
      return {}
    }),
  })
  const frame = (client: unknown, url = 'https://pay.example.test/card') => ({ client, url: () => url }) as unknown as Frame
  const logger = () => ({ log: jest.fn(), error: jest.fn() })

  it("sends Network.configureDurableMessages once on each frame's own session, never on the page's", () => {
    const pageSession = session()
    const frameSent: string[] = []
    const frameSession = session(frameSent)
    const page = { mainFrame: () => frame(pageSession, 'https://shop.example.test/checkout') } as unknown as Page
    const retain = serviceInternals().frameBodyRetention(page, { logger: logger() } as unknown as Target, () => undefined)

    retain(frame(pageSession))
    retain(frame(frameSession))
    retain(frame(frameSession))
    retain(null)

    expect(pageSession.send).not.toHaveBeenCalled()
    expect(frameSent).toEqual(['Network.configureDurableMessages'])
    expect(frameSession.send).toHaveBeenCalledWith('Network.configureDurableMessages', { maxTotalBufferSize: 256 * 1024 * 1024, maxResourceBufferSize: 32 * 1024 * 1024 })
  })

  // Should a navigation give the frame a new session, the new one needs it too.
  it('configures a new session when the same frame comes back on one', () => {
    const first = session()
    const second = session()
    const page = { mainFrame: () => frame(session()) } as unknown as Page
    const retain = serviceInternals().frameBodyRetention(page, { logger: logger() } as unknown as Target, () => undefined)
    const swapping = { client: first, url: () => 'https://pay.example.test/card' }

    retain(swapping as unknown as Frame)
    swapping.client = second
    retain(swapping as unknown as Frame)

    expect(first.send).toHaveBeenCalledTimes(1)
    expect(second.send).toHaveBeenCalledTimes(1)
  })

  it('logs, with the frame URL redacted, when a session refuses the command, and does not throw', async () => {
    const targetLogger = logger()
    const page = { mainFrame: () => frame(session()) } as unknown as Page
    const retain = serviceInternals().frameBodyRetention(page, { logger: targetLogger } as unknown as Target, () => undefined)

    retain(frame(session([], true), 'https://pay.example.test/card?session=secret'))
    await new Promise((resolve) => setImmediate(resolve))

    expect(targetLogger.error).toHaveBeenCalledTimes(1)
    expect(String(targetLogger.error.mock.calls[0]![0])).toContain('https://pay.example.test/card ')
    expect(String(targetLogger.error.mock.calls[0]![0])).not.toContain('secret')
  })

  // An upgrade that removes the internal accessor degrades, it does not crash.
  it('reports once, and carries on, when Puppeteer no longer exposes a frame session', () => {
    const targetLogger = logger()
    const page = { mainFrame: () => ({}) } as unknown as Page
    const retain = serviceInternals().frameBodyRetention(page, { logger: targetLogger } as unknown as Target, () => undefined)

    retain({ url: () => 'https://pay.example.test/card' } as unknown as Frame)
    retain({ url: () => 'https://pay.example.test/other' } as unknown as Frame)

    expect(targetLogger.error).toHaveBeenCalledTimes(1)
    expect(String(targetLogger.error.mock.calls[0]![0])).toContain('cross-site iframes are not retained')
  })

  it('reads a frame session only when it looks like one', () => {
    const client = session()
    expect(frameSessionOf(frame(client))).toBe(client)
    expect(frameSessionOf(frame({}))).toBeUndefined()
    expect(frameSessionOf(frame(undefined))).toBeUndefined()
    const throwing = Object.defineProperty({}, 'client', {
      get: () => {
        throw new Error('detached')
      },
    }) as unknown as Frame
    expect(frameSessionOf(throwing)).toBeUndefined()
  })
})

// The accounting is only as good as its wiring: each of these breaks if the
// listener that feeds PendingScriptReads is removed from detectAttempt.
describe('DetectionService script accounting wiring', () => {
  type Handler = (...args: any[]) => void
  const SETTLE = { deadlineMs: 30, closeGraceMs: 30 }

  function run(
    options: {
      onAction?: (emit: (event: string, ...args: unknown[]) => void, sessionEmit: (event: string, payload: unknown) => void, page: Record<string, unknown>) => void
      onClose?: (emit: (event: string, ...args: unknown[]) => void) => void
      onNavigate?: (emit: (event: string, ...args: unknown[]) => void, page: Record<string, unknown>) => void
      closeFails?: boolean
      onInlineScan?: (scan: number) => void
    } = {},
  ) {
    const handlers = new Map<string, Handler[]>()
    const sessionHandlers = new Map<string, Handler[]>()
    const add = (map: Map<string, Handler[]>, event: string, handler: Handler) => map.set(event, [...(map.get(event) ?? []), handler])
    const session = {
      on: jest.fn((event: string, handler: Handler) => add(sessionHandlers, event, handler)),
      send: jest.fn(async () => ({})),
    }
    const page: Record<string, unknown> = {
      setDefaultTimeout: jest.fn(),
      setCacheEnabled: jest.fn().mockResolvedValue(undefined),
      setDefaultNavigationTimeout: jest.fn(),
      evaluateOnNewDocument: jest.fn().mockResolvedValue(undefined),
      url: jest.fn().mockReturnValue('https://shop.example.test/checkout'),
      mainFrame: jest.fn().mockReturnValue({ _id: 'main' }),
      frames: jest.fn().mockReturnValue([]),
      createCDPSession: jest.fn().mockResolvedValue(session),
    }
    page['on'] = jest.fn((event: string, handler: Handler) => {
      add(handlers, event, handler)
      return page
    })
    const emit = (event: string, ...args: unknown[]): void => handlers.get(event)?.forEach((handler) => handler(...args))
    const sessionEmit = (event: string, payload: unknown): void => sessionHandlers.get(event)?.forEach((handler) => handler(payload))
    const context = {
      newPage: jest.fn().mockResolvedValue(page),
      close: jest.fn(async () => {
        options.onClose?.(emit)
        if (options.closeFails === true) throw new Error('Target closed')
      }),
    }
    const workflowBrowser = { createBrowserContext: jest.fn().mockResolvedValue(context) } as unknown as Browser
    const logger = { log: jest.fn(), error: jest.fn() }
    const workflowTarget = {
      url: 'https://shop.example.test/checkout',
      workflowId: 'default',
      workflow: { definition: { steps: [{ description: 'Pay', waitFor: [{ type: 'button', identifier: 'Pay' }], action: { type: 'click' } }] } },
      logger,
    } as unknown as Target

    const service = new DetectionService({ scriptSettle: SETTLE }) as unknown as DetectionServiceInternals & { getInlineScriptsSettled: () => Promise<unknown> }
    service.applyRealisticUserAgent = jest.fn().mockResolvedValue(undefined)
    service.navigateToTarget = jest.fn().mockImplementation(async () => options.onNavigate?.(emit, page))
    service.waitForInitialActionTarget = jest.fn().mockResolvedValue({ context: page })
    let scans = 0
    service.getInlineScriptsSettled = jest.fn().mockImplementation(async () => {
      options.onInlineScan?.(++scans)
      // Let a read released by the hook settle while the scan is under way.
      await new Promise((resolve) => setTimeout(resolve, 5))
      return { inlineScripts: [], insertions: [] }
    })
    service.executeAction = jest.fn().mockImplementation(async () => options.onAction?.(emit, sessionEmit, page))
    return service.detectAttempt(workflowBrowser, workflowTarget)
  }

  const frame = (client?: unknown) => ({ client, url: () => 'https://pay.example.test/card', parentFrame: () => null }) as unknown as Frame
  const scriptRequest = (url: string, options: { frame?: Frame; id?: string; response?: unknown } = {}) =>
    ({ resourceType: () => 'script', url: () => url, frame: () => options.frame ?? null, id: options.id ?? url, response: () => options.response ?? null, initiator: () => undefined }) as unknown as HTTPRequest

  it('disables the HTTP cache before navigation in independent monitor runs', async () => {
    const pages: Record<string, unknown>[] = []
    for (let attempt = 0; attempt < 2; attempt++) {
      const summary = await run({
        onNavigate: (_emit, page) => {
          expect(page['setCacheEnabled']).toHaveBeenCalledTimes(1)
          expect(page['setCacheEnabled']).toHaveBeenCalledWith(false)
          pages.push(page)
        },
      })
      expect(summary.scriptSummary.unreadScripts).toEqual([])
      expect(summary.scriptSummary.unansweredRequests).toEqual([])
    }
    expect(pages).toHaveLength(2)
    expect(pages[0]).not.toBe(pages[1])
  })

  it.each([false, true])('closes the context and preserves a cache-setup error (close fails: %s)', async (closeFails) => {
    const cacheError = new Error('cache configuration refused')
    const page = { setCacheEnabled: jest.fn().mockRejectedValue(cacheError), evaluateOnNewDocument: jest.fn() }
    const context = { newPage: jest.fn().mockResolvedValue(page), close: closeFails ? jest.fn().mockRejectedValue(new Error('context close refused')) : jest.fn().mockResolvedValue(undefined) }
    const workflowBrowser = { createBrowserContext: jest.fn().mockResolvedValue(context) } as unknown as Browser
    const service = serviceInternals()
    service.navigateToTarget = jest.fn()

    await expect(service.detectAttempt(workflowBrowser, target)).rejects.toBe(cacheError)
    expect(page.setCacheEnabled).toHaveBeenCalledTimes(1)
    expect(page.setCacheEnabled).toHaveBeenCalledWith(false)
    expect(context.close).toHaveBeenCalledTimes(1)
    expect(service.navigateToTarget).not.toHaveBeenCalled()
    expect(page.evaluateOnNewDocument).not.toHaveBeenCalled()
  })

  it('records a script that finished with no response surfaced as unread (requestfinished)', async () => {
    const summary = await run({
      onAction: (emit) => {
        const request = scriptRequest('https://cdn.example.test/pay.js')
        emit('request', request)
        emit('requestfinished', request)
      },
    })
    expect(summary.scriptSummary.unreadScripts).toEqual([expect.objectContaining({ url: 'https://cdn.example.test/pay.js', status: 0, reason: SCRIPT_BODY_WITHOUT_RESPONSE_REASON })])
    expect(summary.scriptSummary.unansweredRequests).toEqual([])
  })

  it("records a script whose body Chrome reported finished on the page's own session as unread, not unanswered", async () => {
    const summary = await run({
      onAction: (emit, sessionEmit) => {
        emit('request', scriptRequest('https://cdn.example.test/pay.js', { id: 'R-1' }))
        sessionEmit('Network.loadingFinished', { requestId: 'R-1' })
      },
    })
    expect(summary.scriptSummary.unreadScripts).toEqual([expect.objectContaining({ url: 'https://cdn.example.test/pay.js', reason: SCRIPT_BODY_WITHOUT_RESPONSE_REASON })])
    expect(summary.scriptSummary.unansweredRequests).toEqual([])
  })

  // Puppeteer never rejects a body read whose session disconnected.
  // The scan after the drain is an await: a read the deadline already recorded
  // as unread must not be compared as well if it completes during it.
  it('seals the run before scanning again after the drain, so a read the deadline recorded is never also compared', async () => {
    const request = scriptRequest('https://cdn.example.test/slow.js')
    let release: (body: string) => void = () => undefined
    const response = {
      request: () => request,
      ok: () => true,
      status: () => 200,
      url: () => 'https://cdn.example.test/slow.js',
      headers: () => ({}),
      text: () => new Promise<string>((resolve) => (release = resolve)),
    }
    const summary = await run({
      onAction: (emit) => {
        emit('request', request)
        emit('response', response)
      },
      // Scan 1 follows the step; scan 2 follows the drain.
      onInlineScan: (scan) => {
        if (scan === 2) release('window.slow = 1')
      },
    })
    expect(summary.scriptSummary.externalScripts).toEqual([])
    expect(summary.scriptSummary.unreadScripts).toEqual([expect.objectContaining({ url: 'https://cdn.example.test/slow.js', status: 200 })])
  })

  it('records a response that lands as the context closes, and whose read never settles, as unread', async () => {
    const request = scriptRequest('https://cdn.example.test/late.js')
    const response = {
      request: () => request,
      ok: () => true,
      status: () => 200,
      url: () => 'https://cdn.example.test/late.js',
      headers: () => ({}),
      text: () => new Promise<string>(() => undefined),
    }
    const summary = await run({ onAction: (emit) => emit('request', request), onClose: (emit) => emit('response', response) })
    expect(summary.scriptSummary.unreadScripts).toEqual([expect.objectContaining({ url: 'https://cdn.example.test/late.js', status: 200, reason: 'the response body was still being read when the browser context closed' })])
    expect(summary.scriptSummary.unansweredRequests).toEqual([])
  })

  it('stops waiting for a detached frame’s request and lists it with the detached-frame reason', async () => {
    const card = frame()
    const summary = await run({
      onAction: (emit) => {
        emit('request', scriptRequest('https://pay.example.test/challenge.js', { frame: card }))
        emit('framedetached', card)
      },
    })
    expect(summary.scriptSummary.unansweredRequests).toEqual([expect.objectContaining({ url: 'https://pay.example.test/challenge.js', reason: SCRIPT_REQUEST_FRAME_DETACHED_REASON })])
  })

  // Issued during the initial navigation (step 0), detached during the
  // workflow's first step: the record must name the step running at the
  // detach, not the one the request was issued in.
  it('records the step running when the frame was detached, and the frame, on a detached request', async () => {
    const card = frame()
    const summary = await run({
      onNavigate: (emit) => emit('request', scriptRequest('https://pay.example.test/challenge.js', { frame: card })),
      onAction: (emit) => emit('framedetached', card),
    })
    expect(summary.scriptSummary.unansweredRequests).toEqual([expect.objectContaining({ step: 0, detachedAtStep: 1, detachedFrameUrl: 'https://pay.example.test/card' })])
  })

  // Closing the context cuts off whatever is still outstanding with its
  // frame: the record names the step the context closed in.
  it('records the step the context closed in on a request still outstanding at the close', async () => {
    const card = frame()
    const summary = await run({ onClose: (emit) => emit('request', scriptRequest('https://pay.example.test/late.js', { frame: card })) })
    expect(summary.scriptSummary.unansweredRequests).toEqual([
      expect.objectContaining({ reason: 'issued after the workflow finished, and no response had arrived when the browser context closed', detachedAtStep: 1, detachedFrameUrl: 'https://pay.example.test/card' }),
    ])
  })

  // A close that failed was not seen to detach anything: no detach is claimed.
  it('records no detach step when the context could not be closed', async () => {
    const card = frame()
    const summary = await run({ closeFails: true, onClose: (emit) => emit('request', scriptRequest('https://pay.example.test/late.js', { frame: card })) })
    expect(summary.scriptSummary.unansweredRequests).toHaveLength(1)
    expect(summary.scriptSummary.unansweredRequests![0]).not.toHaveProperty('detachedAtStep')
  })

  it("retains bodies on a frame's own session when a request is the first sign of it", async () => {
    const frameSession = { on: jest.fn(), send: jest.fn(async () => ({})) }
    await run({ onAction: (emit) => emit('request', scriptRequest('https://pay.example.test/card.js', { frame: frame(frameSession) })) })
    expect(frameSession.send).toHaveBeenCalledWith('Network.configureDurableMessages', expect.any(Object))
  })

  // The same backstop as the page session's, through the frame's own session:
  // an out-of-process frame's Network events never reach the page session.
  it("records a script whose body Chrome reported finished on a frame's own session as unread, not unanswered", async () => {
    const frameHandlers = new Map<string, Handler>()
    const frameSession = { on: jest.fn((event: string, handler: Handler) => frameHandlers.set(event, handler)), send: jest.fn(async () => ({})) }
    const summary = await run({
      onAction: (emit) => {
        emit('request', scriptRequest('https://pay.example.test/card.js', { frame: frame(frameSession), id: 'F-1' }))
        frameHandlers.get('Network.loadingFinished')?.({ requestId: 'F-1' })
      },
    })
    expect(summary.scriptSummary.unreadScripts).toEqual([expect.objectContaining({ url: 'https://pay.example.test/card.js', reason: SCRIPT_BODY_WITHOUT_RESPONSE_REASON })])
    expect(summary.scriptSummary.unansweredRequests).toEqual([])
  })

  // The shim is injected under a per-run sourceURL; the same name must reach
  // both readers of a request's call stack, or every DOM-inserted script's
  // first hop is the shim itself.
  it("strips the injected shim's own frame from answered and unanswered requests alike", async () => {
    const stack = (shim: string, caller: string) => ({ type: 'script', stack: { callFrames: [{ url: shim }, { url: caller }] } })
    const summary = await run({
      onAction: (emit, _sessionEmit, page) => {
        const injected = (page['evaluateOnNewDocument'] as jest.Mock).mock.calls.map(([source]) => String(source)).find((source) => source.includes('__pciAttribution'))
        const shim = /\/\/# sourceURL=(\S+)/.exec(injected ?? '')?.[1]
        if (shim === undefined) throw new Error('the attribution shim was not injected with a sourceURL')
        const answered = { ...scriptRequest('https://cdn.example.test/answered.js'), initiator: () => stack(shim, 'https://js.vendor.test/loader.js') } as unknown as HTTPRequest
        emit('request', answered)
        emit('response', { request: () => answered, ok: () => true, status: () => 200, url: () => 'https://cdn.example.test/answered.js', headers: () => ({}), text: async () => 'window.answered=1' })
        emit('request', { ...scriptRequest('https://cdn.example.test/unanswered.js'), initiator: () => stack(shim, 'https://js.vendor.test/other.js') })
      },
    })
    const answered = summary.scriptSummary.externalScripts.find((script) => script.source.type === 'external' && script.source.url === 'https://cdn.example.test/answered.js')
    expect(answered?.source).toEqual(expect.objectContaining({ initiator: 'https://js.vendor.test/loader.js' }))
    expect(summary.scriptSummary.unansweredRequests).toEqual([expect.objectContaining({ url: 'https://cdn.example.test/unanswered.js', initiatorEvidence: { type: 'stack', topFrameUrl: 'https://js.vendor.test/other.js' } })])
  })
})

describe('describeWaitFailure', () => {
  it('says nothing for a wait that merely timed out or was aborted', () => {
    expect(describeWaitFailure(Object.assign(new Error('Waiting for selector `a` failed'), { name: 'TimeoutError' }))).toBeUndefined()
    expect(describeWaitFailure(Object.assign(new Error('aborted'), { name: 'AbortError' }))).toBeUndefined()
    expect(describeWaitFailure('not an error')).toBeUndefined()
  })

  it('names the innermost cause beneath Puppeteer’s wrappers', () => {
    const root = Object.assign(new Error('Target closed'), { name: 'TargetCloseError' })
    expect(describeWaitFailure(new Error('Waiting for selector `a` failed', { cause: new Error('Waiting failed', { cause: root }) }))).toBe('TargetCloseError: Target closed')
  })

  it('clips a long message', () => {
    expect(describeWaitFailure(new Error('x'.repeat(500)))).toBe(`Error: ${'x'.repeat(200)}`)
  })
})
