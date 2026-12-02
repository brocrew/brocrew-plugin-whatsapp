// One-off hosted check. Run from a throwaway root containing repo/ and original/.
// It uses the original build-only archive. It never links a phone or sends a message.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

assert.ok(process.argv[2], 'Expected isolated runner root')
const root = path.resolve(process.argv[2])
const repo = path.join(root, 'repo')
const original = path.join(root, 'original')
assert.equal(process.env.GITHUB_ACTIONS, 'true')
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted')
assert.ok(['darwin', 'win32'].includes(process.platform))
assert.equal(fs.realpathSync.native(root), root)
assert.ok(root.startsWith(fs.realpathSync.native(process.env.RUNNER_TEMP) + path.sep))
assert.ok(fs.statSync(repo).isDirectory())
assert.equal(execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  'de082090e7442fa863d9364b81632da16afb41c6')
assert.equal(execFileSync('git', ['-C', repo, 'status', '--porcelain=v1'], { encoding: 'utf8' }).trim(), '')
const importFrom = (relative) => import(pathToFileURL(path.join(repo, relative)).href)
const { buildSources, projectBuild } = await importFrom('scripts/gates/plugin-packaged/contract.mjs')
const { listFor } = await importFrom('scripts/gates/plugin-packaged/release.mjs')
const { openPlugins, pluginPage, waitFor } = await importFrom('scripts/gates/plugin-packaged/cdp.mjs')
const { press } = await importFrom('scripts/lib/update-rehearsal-app.mjs')
const { command, startApp, samples, cleanup } =
  await importFrom('scripts/gates/plugin-v2/processes.mjs')
const { prepareNative, bundleServiceStopper } =
  await importFrom('scripts/gates/plugin-v2/service-stopper.mjs')
const { quitAppAndProveServiceStops, closeAfterFailure } =
  await importFrom('scripts/gates/plugin-v2/service-contract.mjs')

const target = process.platform === 'darwin' ? 'darwin-arm64' : 'win32-x64'
const [os, cpu] = target.split('-')
const expected = {
  'darwin-arm64': ['0126dc84029ccd516848ee8987832eb3ae1b789255d89d07dd9bcc684d669da0', 7807345],
  'win32-x64': ['80bcf1ec8089cda6080f715a47e0e04000265330b711f47f0fe6fc15f40f3c46', 8204182],
}[target]
const entry = JSON.parse(fs.readFileSync(path.join(original, 'plugin-list-entry.json'), 'utf8'))
assert.equal(entry.id, 'whatsapp')
assert.equal(entry.version, '0.1.9')
assert.equal(entry.sourceCommit, '53975299c49f09f0a45374387d4673e209fcee2e')
const pin = entry.targets.find((one) => one.os === os && one.cpu === cpu)
assert.ok(pin)
assert.deepEqual([pin.sha256, pin.bytes], expected)
const archive = fs.readFileSync(path.join(original, `whatsapp-${target}.tar.gz`))
assert.deepEqual([createHash('sha256').update(archive).digest('hex'), archive.length], expected)
const appData = path.join(root, 'a')
const fixture = path.join(appData, 'repo-fixture')
fs.mkdirSync(path.join(fixture, 'archives'), { recursive: true, mode: 0o700 })
const { authors: _authors, ...legacyEntry } = entry
fs.writeFileSync(path.join(fixture, 'catalogue.json'), JSON.stringify(listFor({ ...legacyEntry, targets: [pin] })))
fs.writeFileSync(path.join(fixture, 'catalogue-v2.json'), JSON.stringify(listFor({ ...entry, targets: [pin] })))
fs.writeFileSync(path.join(fixture, 'archives', `${pin.sha256}.tar.gz`), archive)

const records = []
const desktop = path.join(repo, 'apps/desktop')
const require = createRequire(path.join(desktop, 'package.json'))
function bin(name) {
  const manifest = require.resolve(`${name}/package.json`)
  const executable = JSON.parse(fs.readFileSync(manifest, 'utf8')).bin
  return path.join(path.dirname(manifest), typeof executable === 'string' ? executable : executable[name])
}
const sources = buildSources(repo)
const productionPath = path.join(repo, 'apps/desktop/src/main/plugins/production.ts')
const originalProduction = fs.readFileSync(productionPath, 'utf8')
const fixtureAnchor = '            !options.fixtureSource &&\n            !devSource &&'
assert.equal(originalProduction.split(fixtureAnchor).length, 2)
const ownerAnchor = '              options.fixtureSource || devSource\n                ? undefined'
assert.equal(originalProduction.split(ownerAnchor).length, 2)
const modernListAnchor = '                        sourceVersion: 2,\n                      })'
assert.equal(originalProduction.split(modernListAnchor).length, 2)
const modernPlanAnchor = "                      source: 'repo-list',\n                      sourceVersion: 2,\n                      appVersion: options.appVersion,"
assert.equal(originalProduction.split(modernPlanAnchor).length, 2)
const projectedProduction = originalProduction
  .replace(fixtureAnchor,
    `            options.fixtureSource === ${JSON.stringify(fixture)} &&\n            !devSource &&`)
  .replace(ownerAnchor, '              devSource\n                ? undefined')
  .replace(modernListAnchor,
    `                        sourceVersion: 2,\n                        fixtureSource: options.fixtureSource,\n                      })`)
  .replace(modernPlanAnchor,
    `${modernPlanAnchor}\n                      fixtureSource: options.fixtureSource,`)
const browser = path.join(root, 'no-browser', process.platform === 'darwin' ? 'chrome' : 'chrome.exe')
const projected = projectBuild(
  sources.original.config,
  sources.original.entry,
  sources.original.composition,
  appData,
  browser,
)
let run
let success = false
let failure
try {
  fs.writeFileSync(sources.configPath, projected.config)
  fs.writeFileSync(sources.entryPath, projected.entry)
  fs.writeFileSync(sources.compositionPath, projected.composition)
  fs.writeFileSync(productionPath, projectedProduction)
  await command(process.execPath, ['scripts/prepare-plugin-node.mjs'], root, records, { cwd: repo })
  await command(process.execPath, [bin('electron-vite'), 'build'], root, records, { cwd: desktop })
  const args = [bin('electron-builder'), process.platform === 'darwin' ? '--mac' : '--win',
    process.platform === 'darwin' ? '--arm64' : '--x64', '--dir', '--config',
    'electron-builder.yml', '--publish', 'never']
  if (process.platform === 'darwin')
    args.push('-c.mac.identity=-', '-c.mac.signIgnore=/Contents/Resources/plugin-node/node$')
  await command(process.execPath, args, root, records, { cwd: desktop, ms: 420000 })
} finally {
  fs.writeFileSync(sources.configPath, sources.original.config)
  fs.writeFileSync(sources.entryPath, sources.original.entry)
  fs.writeFileSync(sources.compositionPath, sources.original.composition)
  fs.writeFileSync(productionPath, originalProduction)
}

const app = path.join(desktop, process.platform === 'darwin' ? 'dist/mac-arm64/BroCrew.app' : 'dist/win-unpacked')
const global = path.join(root, 'g')
const workspace = path.join(root, 'wa')
const native = prepareNative(root, repo)
const stopper = await bundleServiceStopper({ root, repo, records, native })
const service = { root, global, workspace, records, stopper }
const select = (cy) => `[data-plugin="whatsapp"] [data-cy="${cy}"]`
async function card() {
  const result = await run.cdp.evaluate(`return await window.api.plugins.request({kind:'list'})`)
  assert.equal(result?.ok, true)
  return result.cards.find((one) => one.id === 'whatsapp')
}
async function withPluginWitness(stage, work) {
  try {
    return await work()
  } catch (error) {
    const shown = await run.cdp.evaluate(`
      const card = document.querySelector('[data-plugin="whatsapp"]');
      return {tab: document.querySelector('[data-cy="settings-tab-plugins"]')?.getAttribute('aria-selected') ?? null,
        card: card?.innerText.slice(0, 1200) ?? null,
        review: Boolean(card?.querySelector('[data-cy="plugin-review-details"]')),
        confirm: Boolean(document.querySelector('[data-cy="plugin-review-confirm"]'))};
    `).catch(() => ({ unavailable: true }))
    console.error(`Plugin ${stage} witness:`, JSON.stringify(shown))
    throw error
  }
}
async function pressVisible(selector) {
  await waitFor(() => run.cdp.evaluate(`
    const control = document.querySelector(${JSON.stringify(selector)});
    return Boolean(control && control.getClientRects().length && !control.disabled);`), 60000)
  await press(run.cdp, selector)
}
try {
  run = await startApp({ root, app, workspace, global, records })
  await openPlugins(run.cdp)
  assert.equal((await card()).installed, false)
  await withPluginWitness('review', async () => {
    await pressVisible(select('plugin-review-install'))
    await waitFor(() => run.cdp.evaluate(`
      const box = document.querySelector('[data-plugin="whatsapp"] [data-cy="plugin-review-details"]');
      return Boolean(box?.querySelector('[data-cy="plugin-review-confirm"]:not(:disabled)'));`), 60000)
    const review = await run.cdp.evaluate(`
      const box = document.querySelector('[data-plugin="whatsapp"] [data-cy="plugin-review-details"]');
      return [...box.querySelectorAll('bdi')].map((one) => one.textContent.trim());`)
    assert.equal(review[0], '0.1.9')
    assert.equal(review[1], entry.authors.join(', '))
    await pressVisible(select('plugin-review-confirm'))
    // A list request revokes consent. Let the UI finish the confirmed install first.
    await waitFor(() => run.cdp.evaluate(`
      const box = document.querySelector('[data-plugin="whatsapp"]');
      return Boolean(box?.textContent.includes('Installed for all workspaces.') &&
        !box.querySelector('[data-cy="plugin-starting"]'));`), 240000)
  })
  await waitFor(async () => (await card())?.state === 'Running' && (await card())?.installed, 90000)
  assert.equal((await card()).installedVersion, '0.1.9')
  await waitFor(async () => (await samples(global, records, root)).filter((one) =>
    /whatsapp-bridge/i.test(one.name)).length === 1, 60000)
  await press(run.cdp, select('plugin-configure'))
  const page = await pluginPage(run.port)
  try {
    await waitFor(() => page.evaluate(`return document.getElementById('status')?.textContent === 'Not linked.' &&
      document.getElementById('account')?.hidden === true &&
      document.getElementById('link-phone')?.hidden === false`), 60000)
  } finally {
    page.close()
  }
  await press(run.cdp, '[data-cy="plugin-close"]')
  await press(run.cdp, select('plugin-uninstall'))
  await press(run.cdp, '[data-cy="plugin-uninstall-confirm"]')
  await waitFor(async () => (await card())?.installed === false, 90000)
  await waitFor(() => run.cdp.evaluate(`return (document.querySelector('[data-cy="plugins-removal-notice"]')?.textContent ?? '').includes('local data was deleted')`), 10000)
  const notice = await run.cdp.evaluate(`return document.querySelector('[data-cy="plugins-removal-notice"]')?.textContent ?? ''`)
  assert.ok(notice.includes('local data was deleted'))
  assert.ok(!notice.includes('Logout was not confirmed'))
  await waitFor(async () => (await samples(global, records, root)).filter((one) =>
    /whatsapp-bridge/i.test(one.name)).length === 0, 30000)
  await quitAppAndProveServiceStops(service, run)
  success = true
} catch (error) {
  failure = error
} finally {
  if (run && !success) await closeAfterFailure(service, run)
  try {
    const drained = await cleanup(root, records)
    assert.deepEqual(drained, { directClosed: true, twoEmptySamples: true })
  } catch (error) {
    if (failure) console.error('Secondary cleanup error:', error?.message ?? String(error))
    else failure = error
  }
}
if (failure) throw failure
console.log(JSON.stringify({ passed: true, platform: process.platform, version: '0.1.9',
  originalSha256: pin.sha256, installed: true, configuredUnlinked: true,
  uninstalled: true, misleadingNoticeAbsent: true, bridgeStopped: true }))
