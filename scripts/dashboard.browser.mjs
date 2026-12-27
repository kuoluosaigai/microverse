// Smoke-test the real production build against controlled API replies.
// Use a private browser context per case. Nothing reaches a live server.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { fileURLToPath } from 'node:url'

let browser
before(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined })
})
after(async () => browser?.close())

async function openDashboard(t, state) {
  const page = await browser.newPage({ locale: 'zh-CN', reducedMotion: 'reduce' })
  t.after(() => page.close())
  page.setDefaultTimeout(8000)
  await page.route('**/*', async route => {
    const path = new URL(route.request().url()).pathname
    if (!path.startsWith('/api/')) {
      const asset = path.startsWith('/assets/') ? path : '/index.html'
      return route.fulfill({ path: fileURLToPath(new URL('../client/dist' + asset, import.meta.url)) })
    }
    if (path === '/api/auth/login') state.loggedIn = true
    if (path !== '/api/config' && !state.loggedIn) return route.fulfill({ status: 401, json: { success: false } })
    if (path === '/api/apps' && state.offline) return route.fulfill({ status: 500, json: { success: false } })
    const user = { username: 'admin' }
    const data = {
      '/api/auth/me': { user },
      '/api/auth/login': { user },
      '/api/config': { upload: { maxFileSize: 104857600 } },
      '/api/system/version': { current: { version: '1.0.0' } },
      '/api/apps': state.apps || [],
      '/api/apps/1/deploy': { job: state.apps?.[0].deploy, logTail: ['saved log output'] },
    }[path]
    await route.fulfill({ json: { success: true, data } })
  })
  await page.goto('http://localhost:4300/')
  return page
}

test('sign-in and first-load error stay distinct from an empty account', async t => {
  const state = { loggedIn: false, offline: true }
  const page = await openDashboard(t, state)
  await page.locator('[autocomplete=username]').fill('admin')
  await page.locator('[autocomplete=current-password]').fill('test')
  await page.locator('button[type=submit]').click()
  await page.locator('.load-alert').waitFor()
  assert.equal(await page.locator('.empty').count(), 0)
  state.offline = false
  await page.locator('.load-alert button').click()
  await page.locator('.empty').waitFor()
  assert.equal(await page.locator('.load-alert').count(), 0)
})

test('failed refresh keeps data and filters, old deployment logs remain reachable', async t => {
  const state = { loggedIn: true, apps: [
    { id: 1, name: 'alpha', status: 'stopped', deploy_type: 'npm',
      deploy: { live: false, status: 'failed', message: 'failed build', finishedAt: '2020-01-01 00:00:00' } },
    { id: 2, name: 'beta', status: 'stopped', deploy_type: 'npm' },
  ] }
  const page = await openDashboard(t, state)
  await page.locator('.app-row').first().waitFor()
  await page.locator('input[type=search]').fill('BETA')
  assert.deepEqual(await page.locator('.app-row .name').allTextContents(), ['beta'])
  await page.locator('input[type=search]').fill('')
  await page.locator('.list-tools input[type=checkbox]').check()
  state.offline = true
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await page.locator('.load-alert').waitFor()
  assert.deepEqual(await page.locator('.app-row .name').allTextContents(), ['alpha'])
  await page.locator('.app-row .sub .text-link').click()
  assert.match(await page.locator('.ant-drawer pre').innerText(), /saved log output/)
})

test('missing process stays visible under issues and HTTP checks can be saved', async t => {
  const page = await openDashboard(t, { loggedIn: true, apps: [
    { id: 1, name: 'checkout', status: 'missing', deploy_type: 'npm', lastSampleAt: Date.now() - 3600000 },
    { id: 2, name: 'normal', status: 'stopped', deploy_type: 'npm' },
  ] })
  await page.locator('.list-tools input[type=checkbox]').check()
  await page.getByText('进程未找到').waitFor()
  assert.equal(await page.locator('.app-row').count(), 1)
  assert.match(await page.locator('.app-row .metrics').innerText(), /上次采样/)
  await page.locator('summary').click()
  await page.getByRole('button', { name: '健康检查' }).click()
  await page.getByPlaceholder('/health').fill('/ready')
  const request = page.waitForRequest('**/api/apps/1/health')
  await page.locator('.ant-modal-footer .ant-btn-primary').click()
  assert.deepEqual((await request).postDataJSON(), { path: '/ready', codes: '200' })
})

test('rollback requires confirmation and sends the selected full SHA', async t => {
  const page = await openDashboard(t, { loggedIn: true, apps: [
    { id: 1, name: 'demo', deploy_type: 'npm', status: 'running' },
  ] })
  const commit = 'a'.repeat(40)
  await page.route('**/api/apps/1/git', route => route.fulfill({ json: {
    success: true, data: { url: 'https://github.com/o/r', branch: 'main', autoUpdate: true,
      rollbackCommit: commit, deployedCommit: 'b'.repeat(40), webhookUrl: 'https://demo.test/hook', webhookSecret: 'example' }
  } }))
  await page.locator('summary').click()
  await page.getByRole('button', { name: 'Git', exact: true }).click()
  await page.getByRole('button', { name: /回退到 aaaa/ }).click()
  await page.getByText(/暂停自动更新/).waitFor()
  const request = page.waitForRequest('**/api/apps/1/git/rollback')
  await page.locator('.ant-modal-confirm .ant-btn-primary').click()
  assert.deepEqual((await request).postDataJSON(), { commit })
})
