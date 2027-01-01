/**
 * `node strut form-builder:prune [--dry-run] [--tenant=<id>] [--resume-after=<id>]`
 * (RFC-0040 §10): delete submissions older than their form's retention, with their files.
 *
 * In a tenancy app it walks the tenants that have forms (the package's own link table), a page at
 * a time in a stable order, and prunes each in its own tenant scope, so row-level security stays
 * on and nothing reads across tenants. RFC-0029 §8.3 applies: a tenant that fails **stops** the
 * run (never skipped), and the last tenant finished is printed for `--resume-after`. Idempotent:
 * a second run finds nothing more. Schedule it daily
 * (`schedule.command('form-builder:prune').daily()`).
 *
 * @module
 */
import type { AnyCommand } from '@strutvane/framework/console'
import { defineCommand, EXIT } from '@strutvane/framework/console'
import { PruneStopped, type SubmissionService } from './submissions.ts'

/**
 * What the command needs.
 *
 * @example
 * pruneCommand({ submissions: () => builder.submissions, now: () => new Date(), tenancy: () => true, run: (work) => app.run(work) })
 */
export interface PruneCommandOptions {
  readonly submissions: () => SubmissionService
  readonly now: () => Date
  readonly tenancy: () => boolean
  /** Run work with the app booted (`app.run`). */
  readonly run: <T>(work: () => Promise<T>) => Promise<T>
}

/** A tenant id as the command accepts it (tenant ids are UUIDs). */
const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/**
 * The prune command.
 *
 * @example
 * app.addCommand(pruneCommand(options))
 */
export function pruneCommand(options: PruneCommandOptions): AnyCommand {
  return defineCommand({
    name: 'form-builder:prune',
    description: 'Delete form submissions older than their retention',
    details:
      "Each form's settings.retentionDays wins, else retentionDays in config/form-builder.ts; forms with neither keep their submissions. Files of deleted submissions are deleted too. With teams, a team that fails stops the run: fix it, then continue with --resume-after.",
    // --dry-run is the CLI's global flag (count what would be deleted; delete nothing). Declaring
    // it here too shadowed the global, and framework 0.6.2+ refuses --dry-run for a command that
    // doesn't say it supports it (dry_run_unsupported), so `--dry-run` never reached the command.
    supportsDryRun: true,
    flags: {
      tenant: { type: 'string', valueName: '<id>', description: 'Prune only this team' },
      'resume-after': {
        type: 'string',
        valueName: '<id>',
        description: 'Start after this team (the last one a stopped run finished)',
      },
    },
    examples: [
      'node strut form-builder:prune',
      'node strut form-builder:prune --dry-run',
      'node strut form-builder:prune --resume-after=0190a6c2-7f3e-7b51-9f0e-1c2d3e4f5a6b',
    ],
    async run(ctx) {
      const dryRun = ctx.globals.dryRun === true
      const tenant = ctx.flags.tenant
      const resumeAfter = ctx.flags['resume-after']
      const tenancy = options.tenancy()
      for (const [flag, value] of [
        ['--tenant', tenant],
        ['--resume-after', resumeAfter],
      ] as const) {
        if (value === undefined) continue
        if (!tenancy) {
          ctx.out.warn(`${flag} applies only when the app has tenancy (config/tenancy.ts).`)
          return { exitCode: EXIT.USAGE }
        }
        if (!TENANT_ID.test(value)) {
          ctx.out.warn(`${flag} must be a tenant id (a lowercase uuid).`)
          return { exitCode: EXIT.USAGE }
        }
      }
      if (tenant !== undefined && resumeAfter !== undefined) {
        ctx.out.warn('Give --tenant or --resume-after, not both.')
        return { exitCode: EXIT.USAGE }
      }
      try {
        const result = await options.run(() =>
          options.submissions().prune(options.now(), {
            dryRun,
            tenancy,
            ...(tenant === undefined ? {} : { tenant }),
            ...(resumeAfter === undefined ? {} : { resumeAfter }),
          }),
        )
        ctx.out.success(
          dryRun
            ? `${result.deleted} submission(s) would be deleted.`
            : `Deleted ${result.deleted} submission(s).`,
        )
        if (result.filesFailed > 0)
          ctx.out.info(
            `${result.filesFailed} file(s) could not be deleted from the disk; they are left as orphans until their form is deleted.`,
          )
        return { data: { ...result, dryRun } }
      } catch (error) {
        if (!(error instanceof PruneStopped)) throw error
        const cause = error.cause instanceof Error ? error.cause.name : 'an error'
        ctx.out.warn(
          error.tenant === undefined
            ? `Stopped: the list of teams could not be read (${cause}).`
            : `Stopped at team ${error.tenant} (${cause}). Nothing after it was pruned.`,
        )
        ctx.out.warn(
          error.lastTenant === undefined
            ? 'No team was finished; run the command again once the problem is fixed.'
            : `Finished up to team ${error.lastTenant}: continue with --resume-after=${error.lastTenant}`,
        )
        return {
          data: {
            ...error.done,
            dryRun,
            stoppedAt: error.tenant ?? null,
            lastTenant: error.lastTenant ?? null,
          },
          exitCode: EXIT.FAILURE,
        }
      }
    },
  })
}
