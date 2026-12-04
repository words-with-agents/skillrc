/** A mistake the user can fix, such as a wrong name or a missing manifest: printed as one line. */
export class UserError extends Error {}

/** The message of a thrown value, which need not be an `Error`. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `EACCES: permission denied`, without the paths Node appends: the message names them already. */
export function errorText(error: unknown): string {
  const text = errorMessage(error);
  // doctor-disable-next-line typescript/boundaries/no-cross-realm-builtin-instanceof -- the CLI and its tests run in one realm; no vm context creates these errors
  return error instanceof Error && "code" in error ? (text.split(", ")[0] ?? text) : text;
}
