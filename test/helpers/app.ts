/**
 * Shared test setup: a real booted v2 `Application` with the form builder provider, a real
 * database (SQLite through `node:sqlite`, or PGlite: real PostgreSQL in WebAssembly) and the
 * installer's own migration, replayed through the framework's real migration sandbox and run with
 * its real migrator (so the tenancy variant gets composite foreign keys and, on PostgreSQL, the
 * ADR-0007 row-level-security policies).
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import {
  Application,
  type AuthUser,
  DatabaseConnectionToken,
  defineConfig,
  type Policy,
  PolicyRegistryToken,
  ServiceProvider,
} from '@strutvane/framework'
import {
  type Actor,
  HTTP_HOOKS,
  type HttpRequestHookPayload,
  type LogFields,
  type Logger,
  type LogLevel,
} from '@strutvane/framework/contracts'
import { type Clock, ClockToken, HooksToken, LoggerToken } from '@strutvane/framework/core'
import {
  Connection,
  pgliteDriver,
  registerSchema,
  replayInSandbox,
  runMigrations,
  runWithoutTenant,
  runWithTenant,
  sql,
  sqliteDriver,
  unsafeRaw,
} from '@strutvane/framework/database'
import { afterEach } from 'vitest'
import type { FormBuilder } from '../../src/builder.ts'
import { MIGRATION_FILE_NAME, migrationSource } from '../../src/install/stubs.ts'
import { FormBuilderServiceProvider } from '../../src/provider.ts'
import { FormBuilderServiceToken } from '../../src/tokens.ts'

/** A generated 32-byte key (never a fixed test value). */
export const APP_KEY: string = `base64:${randomBytes(32).toString('base64')}`

/** Tenant ids (the framework requires UUIDs). */
export const TENANT_A = '01937e2a-0000-7000-8000-00000000000a'
export const TENANT_B = '01937e2a-0000-7000-8000-00000000000b'

/** A logger that keeps every entry. */
export class MemoryLogger implements Logger {
  readonly entries: { level: LogLevel; message: string; fields: LogFields | undefined }[] = []
  trace(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'trace', message, fields })
  }
  debug(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'debug', message, fields })
  }
  info(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'info', message, fields })
  }
  warn(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'warn', message, fields })
  }
  error(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'error', message, fields })
  }
  fatal(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'fatal', message, fields })
  }
  child(): Logger {
    return this
  }
  isLevelEnabled(): boolean {
    return true
  }
  async flush(): Promise<void> {}
  /** Messages at one level. */
  messages(level: LogLevel): string[] {
    return this.entries.filter((e) => e.level === level).map((e) => e.message)
  }
}

/**
 * A clock that only moves when told to. It starts at the real time: the ORM stamps `created_at`
 * from the wall clock, so prune tests advance from there (a fixed start would stop matching the
 * stored timestamps as the calendar moves on).
 */
export class StepClock implements Clock {
  #now: number
  constructor(start: number = Date.now()) {
    this.#now = start
  }
  now(): number {
    return this.#now
  }
  advance(ms: number): void {
    this.#now += ms
  }
}

const temps: string[] = []
const cleanups: (() => Promise<void>)[] = []

/** A fresh temp folder, removed after the test. */
export function tempDir(prefix = 'form-builder-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined)
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** An actor for `call()`; `tenantId` becomes the request's tenant (the test hook below). */
export function actor(id: string, roles: readonly string[] = [], tenantId?: string): Actor {
  return {
    id,
    type: 'user',
    roles: [...roles],
    attrs: {},
    ...(tenantId === undefined ? {} : { tenantId }),
  } as Actor
}

function has(user: AuthUser | null, role: string): boolean {
  return user !== null && (user as Actor).roles.includes(role)
}

/**
 * The test policy: `admin` may do everything; `editor` may list, view, create and update; `reader`
 * may list, view and read submissions; `member` may submit members forms; a form named `Secret`
 * is visible to admins only.
 */
export class FormPolicy {
  viewAny(user: AuthUser | null): boolean {
    return has(user, 'admin') || has(user, 'editor') || has(user, 'reader')
  }
  view(user: AuthUser | null, form: { readonly name: string }): boolean {
    return this.viewAny(user) && (form.name !== 'Secret' || has(user, 'admin'))
  }
  create(user: AuthUser | null): boolean {
    return has(user, 'admin') || has(user, 'editor')
  }
  update(user: AuthUser | null): boolean {
    return has(user, 'admin') || has(user, 'editor')
  }
  delete(user: AuthUser | null): boolean {
    return has(user, 'admin')
  }
  submit(user: AuthUser | null): boolean {
    return has(user, 'member') || has(user, 'admin')
  }
  viewSubmissions(user: AuthUser | null): boolean {
    return has(user, 'admin') || has(user, 'reader')
  }
  deleteSubmissions(user: AuthUser | null): boolean {
    return has(user, 'admin')
  }
  exportSubmissions(user: AuthUser | null): boolean {
    return has(user, 'admin')
  }
}

/** The default test policy instance. */
export const formPolicy: Policy<{ readonly name: string }> = new FormPolicy()

type Replay = Awaited<ReturnType<typeof replayInSandbox>>
const replays = new Map<boolean, Promise<Replay>>()

/** The replayed migration for a variant (the sandbox runs once per variant per file). */
function replayFor(tenancy: boolean): Promise<Replay> {
  let found = replays.get(tenancy)
  if (found === undefined) {
    found = (async () => {
      const dir = mkdtempSync(join(tmpdir(), 'form-builder-migrations-'))
      writeFileSync(join(dir, MIGRATION_FILE_NAME), migrationSource(tenancy))
      try {
        // 60 s: on a loaded machine the sandbox child alone can take longer than the default 10 s.
        return await replayInSandbox(dir, { timeoutMs: 60_000 })
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })()
    replays.set(tenancy, found)
  }
  return found
}

/** Database engines the suites run on. */
export type EngineName = 'sqlite' | 'pglite'

/** Options for {@link formsApp}. */
export interface FormsAppOptions {
  readonly engine?: EngineName
  readonly tenancy?: boolean
  /** `config/form-builder.ts` (default: none, so every default applies). */
  readonly settings?: Readonly<Record<string, unknown>>
  /** Extra config files (for example `filesystems`). */
  readonly config?: Readonly<Record<string, unknown>>
  /** The policy (default {@link formPolicy}); `null` registers none. */
  readonly policy?: Policy<never> | null
  /** Skip creating the tables. */
  readonly tables?: boolean
  /** Run as a non-owner role after migrating (PostgreSQL: row-level security applies). */
  readonly runtimeRole?: boolean
}

/** What {@link formsApp} returns. */
export interface FormsApp {
  readonly app: Application
  readonly logger: MemoryLogger
  readonly clock: StepClock
  readonly connection: Connection
  readonly basePath: string
  /** Call the app's API as `actor` (anonymous by default). */
  call(
    method: string,
    path: string,
    init?: {
      readonly actor?: Actor | null
      readonly body?: unknown
      readonly raw?: string | FormData
      readonly headers?: Record<string, string>
      readonly ip?: string
    },
  ): Promise<Response>
  /** Call and parse JSON. */
  json(
    method: string,
    path: string,
    init?: { readonly actor?: Actor | null; readonly body?: unknown; readonly ip?: string },
  ): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }>
  /** Run `work` inside the app, in `tenant` when given, with the app's form builder. */
  as<T>(tenant: string | undefined, work: (builder: FormBuilder) => Promise<T>): Promise<T>
  /** Run raw SQL as the connection's role, outside any tenant (test inspection). */
  raw(statement: ReturnType<typeof sql>): Promise<Record<string, unknown>[]>
}

/** A real Application with the form builder provider, booted (APP_ENV=testing). */
export async function formsApp(options: FormsAppOptions = {}): Promise<FormsApp> {
  const tenancy = options.tenancy ?? false
  const engine = options.engine ?? 'sqlite'
  const basePath = tempDir('form-builder-app-')
  mkdirSync(join(basePath, 'storage', 'framework'), { recursive: true })
  mkdirSync(join(basePath, 'storage', 'logs'), { recursive: true })
  mkdirSync(join(basePath, 'storage', 'app', 'private'), { recursive: true })
  const replay = await replayFor(tenancy)
  const connection =
    engine === 'sqlite'
      ? new Connection(sqliteDriver(':memory:'))
      : new Connection(pgliteDriver(await PGlite.create()))
  cleanups.push(() => connection.close())
  if (options.tables !== false) await runMigrations(connection, replay)
  if (options.runtimeRole === true && engine === 'pglite') {
    await runWithoutTenant('test setup', async () => {
      await connection.run(sql`CREATE ROLE app_runtime NOLOGIN`)
      await connection.run(sql`GRANT USAGE ON SCHEMA public TO app_runtime`)
      await connection.run(
        sql`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_runtime`,
      )
      await connection.run(
        sql`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_runtime`,
      )
      await connection.run(sql`SET ROLE app_runtime`)
    })
  }
  registerSchema({
    version: 1,
    tables:
      options.tables === false
        ? {}
        : Object.fromEntries(replay.state.tables.map((table) => [table.name, table])),
  })
  const policy = options.policy === undefined ? formPolicy : options.policy
  class TestProvider extends ServiceProvider {
    override boot(app: Application): void {
      // The auth package's job in a real app: the actor's tenant becomes the request's tenant.
      app.make(HooksToken).on(
        HTTP_HOOKS.request,
        (payload) => {
          const p = payload as HttpRequestHookPayload
          const tenantId = (p.actor as { tenantId?: string } | null)?.tenantId
          if (tenantId === undefined) return undefined
          return { ...p, tenant: { id: tenantId } } as HttpRequestHookPayload
        },
        { name: 'test.tenant' },
      )
      if (policy !== null) app.make(PolicyRegistryToken).register({ name: 'FormBuilder' }, policy)
    }
  }
  const app = Application.configure({
    basePath,
    env: { APP_ENV: 'testing', APP_KEY, APP_URL: 'http://localhost' },
  })
    .withConfig({
      app: defineConfig(() => ({
        name: 'forms',
        env: 'testing',
        debug: false,
        url: 'http://localhost',
        key: APP_KEY,
      })),
      tenancy: defineConfig(() => ({ enabled: tenancy, column: 'tenant_id' })),
      ...(options.settings === undefined
        ? {}
        : { formBuilder: defineConfig(() => options.settings) }),
      ...Object.fromEntries(
        Object.entries(options.config ?? {}).map(([key, value]) => [
          key,
          defineConfig(() => value),
        ]),
      ),
    })
    .withProviders([FormBuilderServiceProvider, TestProvider])
    .create()
  const logger = new MemoryLogger()
  const clock = new StepClock()
  app.container.value(LoggerToken, logger)
  app.container.value(ClockToken, clock)
  app.container.value(DatabaseConnectionToken, connection)
  await app.boot()
  cleanups.push(async () => {
    await app.shutdown()
  })
  const call: FormsApp['call'] = async (method, path, init = {}) => {
    const { actor: who = null, body, raw } = init
    let text: string | Uint8Array | undefined = typeof raw === 'string' ? raw : undefined
    const headers: Record<string, string> = {}
    if (raw instanceof FormData) {
      // Encode the form to bytes first. A Request whose body is a live FormData stream raises an
      // unhandled ERR_INVALID_STATE inside Node's fetch when a consumer cancels it (as the
      // multipart parser rightly does on an over-limit upload): a Node issue, not this package's.
      // The production server feeds the parser its own cancel-safe stream.
      const encoded = new Response(raw)
      headers['content-type'] = encoded.headers.get('content-type') ?? ''
      text = new Uint8Array(await encoded.arrayBuffer())
    } else if (raw === undefined && body !== undefined) {
      text = JSON.stringify(body)
      headers['content-type'] = 'application/json'
    }
    Object.assign(headers, init.headers)
    return app.handle(
      new Request(`http://localhost${path}`, {
        method,
        headers,
        ...(text === undefined ? {} : { body: text }),
      }),
      {
        ip: init.ip ?? '203.0.113.1',
        testing: { withoutCsrf: true, ...(who === null ? {} : { actor: who }) },
      },
    )
  }
  return {
    app,
    logger,
    clock,
    connection,
    basePath,
    call,
    async json(method, path, init) {
      const response = await call(method, path, init)
      const text = await response.text()
      return {
        status: response.status,
        headers: response.headers,
        body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>),
      }
    },
    as(tenant, work) {
      const builder = app.make(FormBuilderServiceToken)
      return app.run(() =>
        tenant === undefined ? work(builder) : runWithTenant(tenant, () => work(builder)),
      )
    },
    async raw(statement) {
      const result = await runWithoutTenant('test inspection', () =>
        connection.run(unsafeRaw('test inspection', statement)),
      )
      return result.rows.map((row) => ({ ...row }))
    },
  }
}
