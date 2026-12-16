/** Exercise Chrome's real HTTP cache for this regression only, then run the CLI. */
import puppeteer from 'puppeteer'

const launch = puppeteer.launch.bind(puppeteer)
puppeteer.launch = async (...args) => {
  const browser = await launch(...args)
  const createContext = browser.createBrowserContext.bind(browser)
  browser.createBrowserContext = async (...contextArgs) => {
    const context = await createContext(...contextArgs)
    const newPage = context.newPage.bind(context)
    context.newPage = async () => {
      const page = await newPage()
      page.setCacheEnabled = async () => {}
      page.on('response', (response) => {
        if (response.request().resourceType() === 'script')
          console.log('CACHE_RESPONSE', JSON.stringify({ path: new URL(response.url()).pathname, document: new URL(page.url()).pathname, status: response.status(), fromCache: response.fromCache() }))
      })
      return page
    }
    return context
  }
  return browser
}

await import('../../../src/main.js')
