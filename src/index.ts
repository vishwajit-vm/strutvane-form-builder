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
  MAX_ACCEPT,
  MAX_DEFINITION_BYTES,
  MAX_FIELDS,
  MAX_FILES_PER_FIELD,
  MAX_HELP,
  MAX_LABEL,
  MAX_OPTIONS,
  readDefinition,
  TEXT_LIMITS,
} from './definition.ts'
export {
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
} from './input.ts'
export { isPublicKey, newPublicKey } from './keys.ts'
export { FORM_BUILDER_MESSAGES, FORM_BUILDER_MESSAGES_EN } from './messages.ts'
export { ENDPOINTS_TABLE, FORMS_TABLE, SUBMISSIONS_TABLE, TABLES, VERSIONS_TABLE } from './names.ts'
export { FormSubmitted, notifySubmission, SUBMITTED_TYPE } from './notify.ts'
export { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, MAX_SCAN, type Page } from './page.ts'
export {
  actorIdOf,
  FORM_BUILDER_TARGET,
  type FormAbility,
  type FormSubject,
  formGuard,
  mayForm,
} from './policy.ts'
export { formBuilderScreens, formsScreen, SCREEN_PERMISSION, submissionsScreen } from './screens.ts'
export {
  type FormListOptions,
  FormService,
  type FormView,
  type LinkTarget,
  type LiveVersion,
  type VersionView,
} from './service.ts'
export {
  CONFIG_KEY,
  DEFAULT_PATH,
  DEFAULT_RATE_LIMIT,
  type FormBuilderSettings,
  type RateLimitSettings,
  resolveSettings,
} from './settings.ts'
export {
  MAX_ANSWERS_BYTES,
  type SubmissionListOptions,
  SubmissionService,
  type SubmissionView,
} from './submissions.ts'
export { FormBuilderToken } from './tokens.ts'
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
