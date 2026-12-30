/**
 * What the command line and the daemon must say alike about the protected Pi door. Both load this
 * file, the command line through `daemon-control`, so it imports nothing.
 */
export const PROTECTED_PI_HTTP_PATH = "/api/protected-pi";
/** The largest request the door takes. */
export const PROTECTED_PI_REQUEST_BYTES = 512 * 1024;
/** What `runner assignment` needs to read the register that a request came from. */
export const PROTECTED_PI_RUNNER_VARIABLES = [
  "RUNNER_CONFIG",
  "RUNNER_SETTINGS",
  "RUNNER_HOME",
  "RUNNER_MACHINE",
] as const;
