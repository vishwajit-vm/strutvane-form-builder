/**
 * The mail sent per submission to a form's `notify` addresses (RFC-0040 §9).
 *
 * It names the form and the submission id, never the answers: answers are personal data, and
 * mail is neither access-controlled nor deletable. Texts come from the catalog
 * (`form-builder.mail.*`). Delivery failures are logged by the caller and never fail the
 * submission, which is already stored.
 *
 * @module
 */
import {
  defineNotification,
  MailNotification,
  type NotificationManager,
} from '@strutvane/framework'

/**
 * The notification type, as queue workers and fakes see it.
 *
 * @example
 * fake.assertSentTo(route, SUBMITTED_TYPE)
 */
export const SUBMITTED_TYPE = 'form-builder.submitted'

/** The most submission mails one address gets per hour. */
export const MAILS_PER_ADDRESS_PER_HOUR = 30

/**
 * The submission notification.
 *
 * @example
 * await manager.sendNow(manager.route('mail', 'team@example.com'), FormSubmitted.with({ form: 'Contact', submission: 12 }))
 */
export const FormSubmitted: ReturnType<
  typeof defineNotification<{ readonly form: string; readonly submission: number }>
> = defineNotification<{ readonly form: string; readonly submission: number }>({
  type: SUBMITTED_TYPE,
  via: () => ['mail'],
  // At most this many per address per hour (the framework counts per team): notify addresses
  // are not verified, so one inbox can't be flooded through a busy or abused form.
  rateLimit: { max: MAILS_PER_ADDRESS_PER_HOUR, perSeconds: 3600 },
  toMail: (_notifiable, data, ctx) =>
    new MailNotification()
      .subject(ctx.t('form-builder.mail.subject', { form: data.form }))
      .line(ctx.t('form-builder.mail.line', { form: data.form, submission: data.submission }))
      .line(ctx.t('form-builder.mail.hint')),
})

/**
 * Send the notification to each address (one mail each, so addresses don't see each other).
 * Returns the number of addresses that failed; never throws.
 *
 * @example
 * const failed = await notifySubmission(manager, ['team@example.com'], 'Contact', 12)
 */
export async function notifySubmission(
  manager: NotificationManager,
  addresses: readonly string[],
  form: string,
  submission: number,
): Promise<number> {
  let failed = 0
  for (const address of addresses) {
    try {
      await manager.sendNow(
        manager.route('mail', address),
        FormSubmitted.with({ form, submission }),
        ['mail'],
      )
    } catch {
      failed += 1
    }
  }
  return failed
}
