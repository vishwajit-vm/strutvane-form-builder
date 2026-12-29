/**
 * Request limits for public submissions (RFC-0040 §6.3), on top of the framework's own.
 *
 * @module
 */

/** The most files one submission may carry, whatever the form's fields allow. */
export const MAX_FILES_PER_REQUEST = 10

/** The most multipart parts (fields and files) one submission may have. */
export const MAX_PARTS = 60

/** The largest text part of a multipart submission, in bytes. */
export const MAX_TEXT_PART: number = 64 * 1024
