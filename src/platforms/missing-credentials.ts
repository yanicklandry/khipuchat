// What an adapter reports when it has no usable credential. It throws instead of ending the
// process: the same adapter runs inside the sync daemon, where process.exit() would stop every
// other platform (and, once the embedding model is loaded, abort the process). The daemon logs
// the message for that account and carries on; a standalone `khipu sync <platform>` prints it
// and exits 1 (src/cli-exit.ts).

export class MissingCredentialsError extends Error {
  /**
   * @param platform the platform name, shown as the "[platform]" prefix by the CLI.
   * @param missing the settings that are empty or unset.
   * @param message what is missing and what to do, without the platform prefix.
   */
  constructor(readonly platform: string, readonly missing: readonly string[], message: string) {
    super(message)
    this.name = 'MissingCredentialsError'
  }
}
