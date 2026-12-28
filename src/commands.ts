/**
 * `node strut form-builder:prune [--dry-run]` (RFC-0040 §10): delete submissions older than
 * their form's retention, with their files.
 *
 * In a tenancy app it walks the tenants listed in the global link table and prunes each in its
 * own tenant scope, so row-level security stays on and nothing reads across tenants. Idempotent:
 * a second run finds nothing more. Schedule it daily
 * (`schedule.command('form-builder:prune').daily()`).
 *
 * @module
 */
import type { AnyCommand } from '@strutvane/framework/console'
import { defineCommand } from '@strutvane/framework/console'
import type { SubmissionService } from './submissions.ts'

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
      "Each form's settings.retentionDays wins, else retentionDays in config/form-builder.ts; forms with neither keep their submissions. Files of deleted submissions are deleted too.",
    flags: {
      'dry-run': { type: 'boolean', description: 'Count what would be deleted; delete nothing' },
    },
    examples: ['node strut form-builder:prune', 'node strut form-builder:prune --dry-run'],
    async run(ctx) {
      const dryRun = ctx.flags['dry-run'] === true
      const result = await options.run(() =>
        options.submissions().prune(options.now(), { dryRun, tenancy: options.tenancy() }),
      )
      ctx.out.success(
        dryRun
          ? `${result.deleted} submission(s) would be deleted.`
          : `Deleted ${result.deleted} submission(s).`,
      )
      if (result.filesFailed > 0)
        ctx.out.info(
          `${result.filesFailed} file(s) could not be deleted from the disk; they are left as orphans.`,
        )
      return { data: { ...result, dryRun } }
    },
  })
}
