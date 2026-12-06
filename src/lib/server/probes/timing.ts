/** How long to wait for a region-0 probe before checking it ourselves, when the monitor sets no timeout. */
export const DEFAULT_ASSIGNMENT_TIMEOUT_MS = 10_000;

/**
 * Added to the monitor's own timeout to get the deadline for a remote check.
 *
 * The probe is running the same service class with the same timeout, so waiting
 * exactly that long would race its own answer and fall back to local at almost
 * the moment the result arrived - doubling the check and throwing away the one
 * that worked. The slack covers the round trip and the probe's own scheduling.
 */
export const REMOTE_SLACK_MS = 5_000;
