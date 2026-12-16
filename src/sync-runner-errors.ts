// Errors of src/sync-runner.ts, in their own module so src/cli-exit.ts can recognise them
// without importing the sync runner (and, through it, the embedding index).

/** Some accounts of a platform failed to sync; the message names each one and its error. */
export class AccountsSyncFailedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AccountsSyncFailedError'
  }
}
