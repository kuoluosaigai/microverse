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
      '/api/system/issues': state.issues,
      '/api/system/version': state.version || { current: { version: '1.0.0' } },
      '/api/system/update/status': { state: { status: 'idle' }, logTail: [] },
      '/api/apps': state.apps || [],
      '/api/apps/1/deploy': { job: state.apps?.[0]?.deploy, logTail: ['saved log output'] },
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
  assert.deepEqual((await request).postDataJSON(), { path: '/ready', codes: '200', autoRollback: false })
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

test('rank apps by CPU, filter HTTP issues and inspect the attempted revision', async t => {
  const page = await openDashboard(t, { loggedIn: true, apps: [
    { id: 2, name: 'quiet', status: 'running', deploy_type: 'npm', metrics: { cpu: 0, memory: 12 } },
    { id: 1, name: 'busy', status: 'running', deploy_type: 'npm', metrics: { cpu: 82, memory: 34 },
      httpHealth: { ok: false, detail: '503', ts: Date.now() } },
  ] })
  await page.route('**/api/apps/1/history', route => route.fulfill({ json: { success: true, data: [
    { id: 1, kind: 'git', finished_at: '2026-01-01 12:00:00', status: 'failed', revision: 'ab'.repeat(20), message: 'unhealthy' }
  ] } }))
  await page.locator('.list-tools select').selectOption('cpu')
  assert.equal(await page.locator('.app-row .name').first().innerText(), 'busy')
  await page.locator('.list-tools input[type=checkbox]').check()
  assert.equal(await page.locator('.app-row').count(), 1)
  await page.getByText(/HTTP 503/).waitFor()
  await page.locator('summary').click()
  await page.getByRole('button', { name: '部署记录' }).click()
  await page.getByText('abababab').waitFor()
  await page.getByText('unhealthy').waitFor()
})

test('automatic updates show the schedule, workflow and a refreshable delivery diagnosis', async t => {
  const checks = { window: '23:00-05:00', requireCI: true, workflow: 'verify.yml', interval: 15 }
  const page = await openDashboard(t, {
    loggedIn: true, apps: [{ id: 1, name: 'demo', deploy_type: 'npm', status: 'running' }],
    version: { current: { version: '1.0.0', shortSha: 'ab12345' }, updateEnabled: true,
      automation: { ...checks, enabled: true, outcome: 'ci_pending' } }
  })
  await page.getByRole('button', { name: /ab12345/ }).click()
  await page.getByText(/等待工作流完成/).waitFor()
  assert.match(await page.locator('.update-checks').innerText(), /23:00-05:00/)
  await page.locator('.ant-modal-footer button').click()
  let verified = false
  await page.route('**/api/apps/1/git', route => route.fulfill({ json: {
    success: true, data: { url: 'https://github.com/o/r', branch: 'main', autoUpdate: true,
      diagnostics: { ...checks, polling: true, webhook_result: verified ? 'push' : 'invalid_signature' } }
  } }))
  await page.locator('summary').click()
  await page.getByRole('button', { name: 'Git', exact: true }).click()
  await page.getByText(/签名无效/).waitFor()
  verified = true
  await page.getByRole('button', { name: '刷新诊断' }).click()
  await page.getByText(/已收到匹配的推送/).waitFor()
})

test('backup dialog shows the last success even after a later scheduled failure', async t => {
  const page = await openDashboard(t, {
    loggedIn: true, apps: [{ id: 1, name: 'backup-demo', deploy_type: 'npm', status: 'running' }]
  })
  await page.route('**/api/apps/1/backup-status', route => route.fulfill({ json: {
    success: true,
    data: { enabled: true, outcome: 'capacity', intervalHours: 24, keep: 7,
      attemptedAt: Date.now(), lastSuccess: Date.now() - 86400000, bytes: 888 }
  } }))
  await page.locator('summary').click()
  await page.getByRole('button', { name: '备份', exact: true }).click()
  await page.getByText(/备份超过恢复容量/).waitFor()
  await page.getByText(/上次成功.*888/).waitFor()
  assert.match(await page.locator('.update-checks').innerText(), /每 24 小时一次，保留 7 份/)
})

test('issue center opens the affected app even when filters hide it', async t => {
  const page = await openDashboard(t, { loggedIn: true, apps: [
    { id: 1, name: 'hidden', status: 'stopped', deploy_type: 'npm' },
  ], issues: {
    items: [{ appId: 1, name: 'hidden', action: 'backup', code: 'backup_overdue' },
      { action: 'update', code: 'ci_unavailable' }],
    disks: [{ volume: 'database', freeMb: 123, thresholdMb: 512 }],
    checkedAt: Date.now(), snapshots: { count: 2, keep: 7 },
  } })
  await page.locator('input[type=search]').fill('absent')
  await page.getByRole('button', { name: /待处理事项 · 2/ }).click()
  await page.getByText(/无法核对工作流/).waitFor()
  assert.match(await page.locator('.disk-summary').innerText(), /123 MiB/)
  await page.getByRole('button', { name: /检查备份/ }).click()
  assert.match(await page.locator('.ant-modal-title').innerText(), /hidden/)
})

test('stopped Git apps can opt into blue/green with HTTP readiness', async t => {
  const page = await openDashboard(t, { loggedIn: true, apps: [
    { id: 1, name: 'chat', status: 'stopped', deploy_type: 'npm', git: { auto_update: 1, last_status: 'idle' } },
  ] })
  await page.locator('summary').click()
  await page.getByRole('button', { name: '健康检查' }).click()
  await page.getByPlaceholder('/health').fill('/readyz')
  await page.getByRole('checkbox', { name: '蓝绿部署' }).check()
  const request = page.waitForRequest('**/api/apps/1/health')
  await page.locator('.ant-modal-footer .ant-btn-primary').click()
  assert.deepEqual((await request).postDataJSON(), {
    path: '/readyz', codes: '200', autoRollback: false, blueGreen: true,
  })
})

test('live releases show the serving SHA, retry status and matching backup in history', async t => {
  const now = Date.now()
  const page = await openDashboard(t, {
    loggedIn: true, apps: [{ id: 1, name: 'demo', status: 'running', deploy_type: 'npm' }],
    issues: {
      items: [], disks: [], checkedAt: now,
      snapshots: { count: 3, keep: 7, hours: 24, savedAt: now, verifiedAt: now },
      releases: [{ id: 1, name: 'demo', color: 'green', phase: 'observing', confirmed: 'a'.repeat(40),
        previous: 'a'.repeat(40), candidate: 'b'.repeat(40), archiveRevision: 'c'.repeat(40),
        archiveAt: now, status: 'running', started: now - 5000,
        deadline: now + 25000, peakCpu: 17.5, peakMemory: 1048576, connections: 4, remaining: 2 }],
      deliveries: [{ event: 'update_failed', app: 'demo', state: 'pending', attempts: 1, updated: now, due: now + 15000 }],
    },
  })
  await page.route('**/api/apps/1/history', route => route.fulfill({ json: { success: true, data: [
    { id: 1, kind: 'git', finished_at: '2026-01-01 12:00:00', status: 'succeeded',
      revision: 'a'.repeat(40), durationMs: 12000, backupAt: now, releaseId: '42'.repeat(16), phase: 'healthy',
      trace: { diskDropMb: 220, stages: [{ name: 'install', at: now - 800, end: now, freeDiskMb: 750, freeMemoryMb: 310 }] } },
  ] } }))
  const release = page.locator('.release-overview')
  assert.match(await release.innerText(), /接流观察中/)
  assert.match(await release.locator('.slot-green').innerText(), /bbbbbbbb/)
  assert.match(await release.innerText(), /cccccccc/)
  assert.match(await release.locator('.release-numbers').innerText(), /17.5%/)
  await page.getByRole('button', { name: /待处理事项 · 0/ }).click()
  assert.match(await page.locator('.delivery-log').innerText(), /待重试/)
  await page.getByText('最近恢复验证', { exact: false }).waitFor()
  await release.locator('.release-head button').click()
  await page.getByText('microverse-' + now + '.zip').waitFor()
  const history = page.locator('.release-list')
  assert.match(await history.innerText(), /#42424242/)
  await history.locator('summary').click()
  assert.match(await history.innerText(), /最大增幅 · 220\sMiB/)
  assert.match(await history.innerText(), /剩余磁盘 750\sMiB/)
})

test('a healthy observation is not a restart prompt or an issue, and timeline is readable on mobile', async t => {
  const now = Date.now()
  const page = await openDashboard(t, {
    loggedIn: true, apps: [{
      id: 1, name: 'chat', status: 'running', deploy_type: 'npm', blue_green: 1,
      git: { pending_restart: 'b'.repeat(40), deployed_commit: 'a'.repeat(40), last_status: 'updating' },
      deploy: { live: true, status: 'running', step: 'proxy', kind: 'pull' },
    }],
    issues: { items: [], disks: [], snapshots: { count: 1, keep: 7 }, checkedAt: now,
      releases: [{ id: 1, name: 'chat', phase: 'observing', color: 'green', status: 'running',
        candidate: 'b'.repeat(40), previous: 'a'.repeat(40), started: now - 5000, deadline: now + 25000,
        trace: { capacity: { partial: true, warning: true, diskMb: 3200, checkoutMb: 35, memoryMb: 800 },
          stages: [{ name: 'launch', at: now - 2500, end: now - 1500, memoryMb: 512, cpu: 17 }] } }],
    },
  })
  await page.setViewportSize({ width: 390, height: 850 })
  const row = page.locator('.app-row')
  assert.match(await row.innerText(), /接流观察中/)
  assert.doesNotMatch(await row.innerText(), /待启动|更新反向代理/)
  assert.match(await page.locator('.release-capacity').innerText(), /扫描不完整/)
  await page.locator('.release-trace summary').click()
  assert.match(await page.locator('.release-trace ol').innerText(), /512\sMiB/)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.locator('.list-tools input[type=checkbox]').check()
  assert.equal(await row.count(), 0)
})

test('operators can compare staged and live revisions and run an isolated drill', async t => {
  const now = Date.now()
  const page = await openDashboard(t, {
    loggedIn: true,
    apps: [{ id: 1, name: 'site', status: 'stopped', deploy_type: 'http-server',
      git: { deployed_commit: 'a'.repeat(40), staged_commit: 'b'.repeat(40), last_status: 'staged' } }],
    issues: {
      items: [], disks: [], checkedAt: now, snapshots: { hours: 24, count: 1, keep: 7, localCheckedAt: now },
      releases: [{ id: 1, name: 'site', status: 'stopped', color: 'blue', confirmed: 'a'.repeat(40),
        staged: 'b'.repeat(40), archiveRevision: 'c'.repeat(40), archiveAt: now, archiveCheckedAt: now }]
    }
  })
  await page.setViewportSize({ width: 390, height: 850 })
  await page.route('**/api/system/recovery/drill', route => route.fulfill({ json: { success: true, data: { verifiedAt: now } } }))
  await page.route('**/api/apps/1/history', route => route.fulfill({ json: { success: true, data: [
    { id: 9, kind: 'git', status: 'staged', finished_at: '2026-01-01 12:00:00', revision: 'b'.repeat(40), durationMs: 1200 },
    { id: 8, kind: 'git', status: 'succeeded', finished_at: '2026-01-01 11:00:00', revision: 'a'.repeat(40), durationMs: 7600 },
  ] } }))
  assert.match(await page.locator('.app-row').innerText(), /已下载，待启动验证 · bbbbbbbb/)
  await page.getByRole('button', { name: /待处理事项/ }).click()
  await page.getByRole('button', { name: '立即演练恢复' }).click()
  await page.getByText('恢复演练通过').waitFor()
  await page.getByRole('button', { name: /蓝绿发布/ }).click()
  assert.match(await page.locator('.release-overview').innerText(), /已核验/)
  await page.locator('.release-head .text-link').click()
  await page.locator('.release-list').waitFor()
  for (const box of await page.locator('.release-list .ant-checkbox-wrapper').all()) await box.click()
  const table = await page.locator('.release-compare').innerText()
  assert.match(table, /bbbbbbbb/)
  assert.match(table, /aaaaaaaa/)
  assert.match(table, /7\.60/)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
})

test('ZIP inspection precedes restore and confirmation submits the inspected digest', async t => {
  const page = await openDashboard(t, { loggedIn: true, apps: [] })
  const sha256 = 'd'.repeat(64)
  let restored = 0
  await page.route('**/api/apps/restore*', route => {
    if (!route.request().url().includes('preview=true')) restored++
    return route.fulfill({ json: { success: true, data: {
      name: 'site', sha256, revision: 'a'.repeat(40), verified: false
    } } })
  })
  await page.locator('input[type=file][accept=".zip"]').setInputFiles({
    name: 'manual.zip', mimeType: 'application/zip', buffer: Buffer.from('fixture')
  })
  await page.getByText(/本机没有匹配的校验记录/).waitFor()
  assert.equal(restored, 0)
  const request = page.waitForRequest('**/api/apps/restore')
  await page.locator('.ant-modal-confirm .ant-btn-primary').click()
  assert.ok((await request).postDataBuffer().includes(Buffer.from(sha256)))
  assert.equal(restored, 1)
})
