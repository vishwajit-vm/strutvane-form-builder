/**
 * The mail sent per submission to a form's `notify` addresses (RFC-0040 §9).
 *
 * - **No answers in the mail:** answers are personal data, and mail is neither access-controlled
 *   nor deletable. The mail names the form (in the body, as plain text) and the submission's uuid.
 * - **No editor text in the subject:** the subject is the catalog text
 *   `form-builder.mail.subject`, so a form name chosen by a tenant editor can't turn the app's
 *   own mail into a phishing headline.
 * - **Delivery:** through the queue (`notify.queue` names a connection; `'default'` is the app's
 *   default connection), or with `notify.queue: false` after the response is written, within a
 *   total budget of {@link AFTER_RESPONSE_BUDGET_MS}. Either way, a failure is logged by the
 *   caller and never fails the submission, which is already stored.
 *
 * Who may be mailed (the allowlist with tenancy) and how many mails go out (the team and inbox
 * budgets) are decided before this module is called (`input.ts`, `ratelimit.ts`).
 *
 * @module
 */
import {
  type DefinedNotification,
  defineNotification,
  MailNotification,
  type NotificationManager,
} from '@strutvane/framework'

/**
 * The notification type, as queue workers and fakes see it.
 *
 * @example
 * fake.assertSentTimes(notification, 2)
 */
export const SUBMITTED_TYPE = 'form-builder.submitted'

/** The longest the after-response delivery of one submission's mails may take, in ms. */
export const AFTER_RESPONSE_BUDGET_MS = 5000

/**
 * The data a submission mail carries: the form's name and the submission's uuid. Nothing else
 * (never an answer).
 *
 * @example
 * const data: SubmittedData = { form: 'Contact', submission: '0190a6c2-7f3e-7b51-9f0e-1c2d3e4f5a6b' }
 */
export interface SubmittedData {
  readonly form: string
  readonly submission: string
  readonly [key: string]: string
}

/** One class per delivery setting, so the provider, a worker and a test fake see the same class. */
const byQueue = new Map<string | false, DefinedNotification<SubmittedData>>()

/**
 * The submission notification for one delivery setting. The provider takes it from
 * `notify.queue` and registers it with the manager, so a queue worker can render a queued one.
 * The same setting always gives the same class (a fake's `assertSentTimes` matches by class).
 *
 * @example
 * const FormSubmitted = submittedNotification('default')
 * app.make(NotificationManagerToken).register(FormSubmitted)
 */
export function submittedNotification(queue: string | false): DefinedNotification<SubmittedData> {
  let found = byQueue.get(queue)
  if (found === undefined) {
    found = define(queue)
    byQueue.set(queue, found)
  }
  return found
}

function define(queue: string | false): DefinedNotification<SubmittedData> {
  return defineNotification<SubmittedData>({
    type: SUBMITTED_TYPE,
    via: () => ['mail'],
    queue: queue === false ? false : queue === 'default' ? {} : { connection: queue },
    toMail: (_notifiable, data, ctx) =>
      new MailNotification()
        .subject(ctx.t('form-builder.mail.subject'))
        .line(ctx.t('form-builder.mail.line', { form: data.form, submission: data.submission }))
        .line(ctx.t('form-builder.mail.hint')),
  })
}

/**
 * Send the notification to each address (one mail each, so addresses don't see each other):
 * queued with `queued`, else right away. Returns the number of addresses that failed; never
 * throws.
 *
 * @example
 * const failed = await notifySubmission(manager, FormSubmitted, ['team@example.com'], data, true)
 */
export async function notifySubmission(
  manager: NotificationManager,
  notification: DefinedNotification<SubmittedData>,
  addresses: readonly string[],
  data: SubmittedData,
  queued: boolean,
): Promise<number> {
  let failed = 0
  for (const address of addresses) {
    try {
      const route = manager.route('mail', address)
      if (queued) await manager.send(route, notification.with(data).afterCommit())
      else await manager.sendNow(route, notification.with(data), ['mail'])
    } catch {
      failed += 1
    }
  }
  return failed
}

/**
 * Run `work`, giving up after `ms` (the after-response budget): `'timeout'` when it took longer.
 * The work itself is not cancelled (a mail transport has no abort), only no longer waited for.
 *
 * @example
 * const outcome = await withinBudget(() => send(), 5000)
 */
export async function withinBudget<T>(work: () => Promise<T>, ms: number): Promise<T | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms)
    timer.unref?.()
  })
  try {
    return await Promise.race([work(), timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
