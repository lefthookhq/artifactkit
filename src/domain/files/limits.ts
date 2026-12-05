/** Limits of the `files` capability. Fixed by the contract where the contract states them. */

const MIB = 1024 * 1024;
/** `list`: at most 500 entries per page. */
export const MAX_LIST_PAGE = 500;
/** `read`: default and maximum bytes per call (25 MiB). */
export const MAX_READ_BYTES = 25 * MIB;
/** `download`: the project's own limit, 512 MiB. */
export const MAX_DOWNLOAD_BYTES = 512 * MIB;
/**
 * Entries a single listing may walk. Paging is stateless (each page re-walks), so an unbounded folder
 * would make every page slower than the last; past this the call is `too_large` and the page lists a
 * sub-folder instead. Adapters may lower it.
 */
export const MAX_LIST_SCAN = 20_000;
export const MAX_LIST_DEPTH = 64;
/** What `asSampleTools().read_project_file` returns per call (the contract says about 12 KB). */
export const SAMPLE_READ_BYTES = 12 * 1024;
