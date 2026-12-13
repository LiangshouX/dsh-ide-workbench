/**
 * The fence of the plugin against the Connection service of the running host.
 *
 * DSH 0.2.2-rc.2 removed `Connection.requestRejection` and replaced it with
 * `Connection.admit`, and made WebServer routes authenticated by default. The
 * plugin used to re-run the admission on every request:
 *
 *   1. on 0.3.0 the old name was gone, the TypeError escaped the route and
 *      the WebServer answered a bare HTTP 400;
 *   2. once the name was adapted, the SECOND admission of a request the
 *      carrier had already admitted was refused, so every route answered the
 *      plugin's own 403 "forbidden".
 *
 * The contract these cases pin: the carrier owns authentication (the routes
 * declare `auth: 'required'`), the fence only keeps the browser
 * confused-deputy markers, and a pre-0.2.2 host - whose plugin routes were
 * public - still gets its `requestRejection()` authentication.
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
 * @returns {{ctx: any, routes: any[], upgrades: any[], disposers: Function[]}} the mount
 */
function mount(connection) {
  const routes = []
  const upgrades = []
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
      registerUpgrade(spec) { upgrades.push(spec); return () => {} },
    },
  }
  apply(ctx)
  return { ctx, routes, upgrades, disposers }
}

/** One JSON request of the API route. */
function request(headers = {}) {
  const payload = Buffer.from('{}', 'utf8')
  return {
    method: 'POST',
    url: '/ide-workbench/api/workspace.list',
    headers,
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

/** Run one `workspace.list` request through the JSON route. */
async function callRoute(connection, headers, t) {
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
  await route.handler(request(headers), answer)
  return answer
}

/** The error code of one failure envelope. */
function errorCode(answer) {
  return JSON.parse(answer.body).error.code
}

const SELF = { host: '127.0.0.1:12210', origin: 'http://127.0.0.1:12210' }

test('every route asks the carrier to authenticate it', (t) => {
  // The explicit declaration is what makes the fence safe: from 0.2.2-rc.2
  // on, the carrier authenticates the request before the handler runs, so the
  // handler must not re-run the admission.
  const { routes, upgrades, disposers } = mount({ admit: () => ({ peer: {} }) })
  t.after(() => { for (const dispose of disposers) dispose() })
  assert.equal(routes.find(route => route.path === '/ide-workbench/api')?.auth, 'required')
  assert.equal(routes.find(route => route.path === '/ide-workbench/raw')?.auth, 'required')
  assert.equal(upgrades.find(route => route.path === '/ide-workbench/ws/terminal')?.auth, 'required')
})

test('the fence does not re-admit a request the carrier already admitted', async (t) => {
  // The regression: 0.3.0 refused the second admission of the same request,
  // and every route answered 403 "forbidden". The stub would refuse - the
  // fence must not ask it at all.
  let calls = 0
  const answer = await callRoute({
    admit() {
      calls += 1
      return { rejection: 401 }
    },
  }, SELF, t)
  assert.equal(answer.status, 200)
  assert.equal(JSON.parse(answer.body).ok, true)
  assert.equal(calls, 0, 'the carrier owns admission; the fence must not call admit()')
})

test('the browser confused-deputy markers decide the current host', async (t) => {
  const admitted = { admit: () => ({ peer: {} }) }
  const cases = [
    ['same origin', SELF, 200],
    ['no origin (non-browser or Desktop forwarder)', { host: SELF.host }, 200],
    ['origin null', { host: SELF.host, origin: 'null' }, 403],
    ['foreign origin', { host: SELF.host, origin: 'http://evil.example' }, 403],
    ['cross-site fetch', { host: SELF.host, 'sec-fetch-site': 'cross-site' }, 403],
    ['LAN authority', { host: '192.168.1.20:12210', origin: 'http://192.168.1.20:12210' }, 200],
  ]
  for (const [name, headers, status] of cases) {
    const answer = await callRoute(admitted, headers, t)
    assert.equal(answer.status, status, name)
  }
})

test('a pre-0.2.2 host keeps its requestRejection authentication', async (t) => {
  // Before 0.2.2-rc.2 plugin routes were public: the Connection call was the
  // authentication, so a fence that ignored it would expose the API.
  const allowed = await callRoute({ requestRejection: () => undefined }, { host: SELF.host }, t)
  assert.equal(allowed.status, 200)

  const refused = await callRoute({ requestRejection: () => 'rejected' }, { host: SELF.host }, t)
  assert.equal(refused.status, 403)
  assert.equal(errorCode(refused), 'forbidden')

  const broken = await callRoute({ requestRejection() { throw new Error('the fence broke') } }, { host: SELF.host }, t)
  assert.equal(broken.status, 403)
  assert.equal(errorCode(broken), 'forbidden')
})

test('a host without an admission API denies instead of throwing', async (t) => {
  const answer = await callRoute({}, { host: SELF.host }, t)
  assert.equal(answer.status, 403)
  assert.equal(errorCode(answer), 'forbidden')
})
