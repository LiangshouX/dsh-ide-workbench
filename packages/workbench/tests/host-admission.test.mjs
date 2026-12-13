/**
 * The fence of the plugin against the Connection service of the running host.
 *
 * DSH 0.2.2-rc.2 removed `Connection.requestRejection` and replaced it with
 * `Connection.admit`. The plugin talked to the old name only, and the fence
 * runs before the `try` of the route: the TypeError became a rejected route
 * promise, the WebServer answered it with a bare HTTP 400 (no JSON), and the
 * client showed "HTTP 400" for every request of the workbench on DSH 0.3.0.
 *
 * These cases pin the fence to both shapes of the service - and to the rule
 * that a fence which cannot decide denies instead of throwing.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/index.js'

/**
 * Mount the plugin over a context with one given Connection service.
 * @param {object} connection the shape of the Connection service
 * @returns {{ctx: any, routes: any[], disposers: Function[]}} the mount
 */
function mount(connection) {
  const routes = []
  const disposers = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get: () => undefined,
    provide: () => () => {},
    effect(execute) {
      const result = execute()
      if (typeof result === 'function') disposers.push(result)
      return () => {}
    },
    subprocess: { spawn() { throw new Error('the test must not start a process') } },
    connection,
    workspaceRegistry: { list: () => [], create: async () => ({}) },
    webServer: {
      register(spec) { routes.push(spec); return () => {} },
      registerUpgrade() { return () => {} },
    },
  }
  apply(ctx)
  return { ctx, routes, disposers }
}

/** One JSON request of the API route. */
function request(method) {
  const payload = Buffer.from('{}', 'utf8')
  return {
    method: 'POST',
    url: `/ide-workbench/api/${method}`,
    headers: {},
    async *[Symbol.asyncIterator]() { yield payload },
  }
}

/** A response that keeps what was written into it. */
function response() {
  return {
    headersSent: false,
    status: 0,
    body: '',
    writeHead(status) { this.status = status },
    end(chunk) { this.body = String(chunk) },
    on() {},
    off() {},
  }
}

/** Run `workspace.list` through the JSON route of a freshly mounted plugin. */
async function callWorkspaceList(connection, t) {
  const profile = await mkdtemp(join(tmpdir(), 'iwb-admission-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  const previous = process.env.DSH_PROFILE_DIR
  process.env.DSH_PROFILE_DIR = profile
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = previous
  })
  const { routes, disposers } = mount(connection)
  t.after(() => { for (const dispose of disposers) dispose() })
  const route = routes.find(item => item.path === '/ide-workbench/api')
  assert.ok(route, 'the plugin mounts its JSON API route')
  const answer = response()
  await route.handler(request('workspace.list'), answer)
  return answer
}

test('the fence speaks admit() of the current Connection', async (t) => {
  // DSH 0.3.0: no requestRejection at all. This used to reject the route
  // promise, which the WebServer answers with a bare 400.
  const answer = await callWorkspaceList({ admit: () => ({ peer: { principal: { kind: 'owner' } } }) }, t)
  assert.equal(answer.status, 200)
  const body = JSON.parse(answer.body)
  assert.equal(body.ok, true)
})

test('the fence still speaks requestRejection() of an older Connection', async (t) => {
  const answer = await callWorkspaceList({ requestRejection: () => undefined }, t)
  assert.equal(answer.status, 200)
  assert.equal(JSON.parse(answer.body).ok, true)
})

test('a refused admission is answered with the JSON envelope, not a bare 400', async (t) => {
  const answer = await callWorkspaceList({ admit: () => ({ rejection: 401 }) }, t)
  assert.equal(answer.status, 403)
  const body = JSON.parse(answer.body)
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'forbidden')
})

test('a fence that cannot ask denies instead of throwing', async (t) => {
  // A Connection with neither method (or one whose admission throws) must not
  // turn into a rejected route promise: the client gets an answer it can show.
  const missing = await callWorkspaceList({}, t)
  assert.equal(missing.status, 403)
  assert.equal(JSON.parse(missing.body).error.code, 'forbidden')

  const broken = await callWorkspaceList({ admit() { throw new Error('the fence broke') } }, t)
  assert.equal(broken.status, 403)
  assert.equal(JSON.parse(broken.body).error.code, 'forbidden')
})
