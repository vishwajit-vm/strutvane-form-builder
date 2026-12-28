/**
 * `@strutvane/form-builder`: admin-designed forms with server-side validation, versioned
 * definitions, public and members-only submission links, per-team submissions with uploads, CSV
 * export, notification mails, spam protection and retention (hub RFC-0040).
 *
 * @example
 * import { forms } from '@strutvane/form-builder'
 * const form = await forms().create({ name: 'Contact', access: 'public', fields: [{ name: 'email', type: 'email', label: 'Email', required: true }] })
 * await forms().publish(form.id)
 *
 * @module
 */
export { FormBuilder } from './builder.ts'
export { type PruneCommandOptions, pruneCommand } from './commands.ts'
export { answerCell, BOM, csvCell, csvLine } from './csv.ts'
export {
  checkDefinition,
  type DefinitionLimits,
  FIELD_TYPES,
  type FieldDefinition,
  type FieldOption,
  type FieldRules,
  type FieldType,
  type FormDefinition,
  isCalendarDate,
  largestAnswersBytes,
  MAX_ACCEPT,
  MAX_ANSWERS_BYTES,
  MAX_DEFINITION_BYTES,
  MAX_FIELDS,
  MAX_FILES_PER_FIELD,
  MAX_HELP,
  MAX_LABEL,
  MAX_OPTIONS,
  readDefinition,
  SNIFFABLE_TYPES,
  TEXT_LIMITS,
} from './definition.ts'
export { type DiskFacts, diskIsPrivate } from './disks.ts'
export {
  corrupt,
  FormBuilderError,
  type FormBuilderErrorCode,
  type FormBuilderProblem,
  ISSUE_MESSAGES,
  invalid,
  isFormBuilderError,
  issue,
  MAX_ISSUES,
  PROBLEMS,
} from './errors.ts'
export { forms } from './facade.ts'
export {
  ANY_ADDRESS,
  addressAllowed,
  checkChange,
  checkCreate,
  DEFAULT_FORM_SETTINGS,
  FORM_ACCESS,
  FORM_STATUSES,
  type FormAccess,
  type FormChange,
  type FormCreate,
  type FormSettings,
  type FormStatus,
  type InputRules,
  type NotifyRules,
} from './input.ts'
export { isPublicKey, keyHash, keysMatch, newPublicKey } from './keys.ts'
export { FORM_BUILDER_MESSAGES, FORM_BUILDER_MESSAGES_EN } from './messages.ts'
export {
  ENDPOINTS_TABLE,
  FORMS_TABLE,
  SUBMISSIONS_TABLE,
  TABLES,
  UUID,
  VERSION_KEY,
  VERSIONS_TABLE,
} from './names.ts'
export {
  AFTER_RESPONSE_BUDGET_MS,
  notifySubmission,
  SUBMITTED_TYPE,
  type SubmittedData,
  submittedNotification,
} from './notify.ts'
export { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, MAX_SCAN, type Page } from './page.ts'
export {
  actorIdOf,
  FORM_ABILITIES,
  FORM_BUILDER_TARGET,
  type FormAbility,
  type FormSubject,
  formGuard,
  mayForm,
} from './policy.ts'
export {
  formBuilderScreens,
  formsScreen,
  SCREEN_PERMISSION,
  type ScreenOptions,
  submissionsScreen,
} from './screens.ts'
export {
  type FormListOptions,
  FormService,
  type FormServiceOptions,
  type FormView,
  type LinkTarget,
  type LiveVersion,
  type VersionView,
} from './service.ts'
export {
  CONFIG_KEY,
  DEFAULT_NOTIFY,
  DEFAULT_PATH,
  DEFAULT_RATE_LIMIT,
  DEFAULT_UI_PATH,
  DEFAULT_VIEW_PERMISSION,
  type FormBuilderSettings,
  type NotifySettings,
  type RateLimitSettings,
  resolveSettings,
} from './settings.ts'
export {
  type PruneOptions,
  type PruneResult,
  PruneStopped,
  type SubmissionListOptions,
  SubmissionService,
  type SubmissionView,
} from './submissions.ts'
export { FormBuilderServiceToken } from './tokens.ts'
export {
  type Answers,
  type AnswerValue,
  type CheckResult,
  type CompileOptions,
  compileForm,
  type FileLike,
  type FormValidator,
  normaliseEmail,
} from './validator.ts'
