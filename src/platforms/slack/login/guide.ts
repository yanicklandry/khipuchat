/** Text shown by `khipu slack login`: risk notice, console snippet, manual browser steps. */

export const RISK_NOTICE: string = [
  'Before you continue, please note:',
  '  - Session tokens are an unofficial access method: Slack does not document them for third-party use.',
  '  - Using them may conflict with the terms of use of your workspace; check with the workspace owner when in doubt.',
  '  - A session token stops working when you sign out of that browser session, or when Slack detects unusual access.',
  '  - Unusual-access detection is more likely when the token is used from a datacenter IP address (for example a cloud server).',
  '  - On Enterprise Grid, session tokens rotate frequently, so you may need to run this login again more often.',
].join('\n')

export const CONSOLE_SNIPPET: string =
  'copy(JSON.stringify(Object.values(JSON.parse(localStorage.localConfig_v2).teams).map(t => ({ id: t.id, name: t.name, url: t.url, token: t.token }))))'

/** Step-by-step manual capture instructions, including the console snippet. */
export function browserSteps(): string {
  return [
    'Capture your Slack session in a browser:',
    '  1. Open https://app.slack.com in a browser and sign in to every workspace you want to archive.',
    '  2. Open the developer tools console (Chrome: View => Developer => JavaScript Console; Firefox: Tools => Browser Tools => Web Developer Tools => Console).',
    '  3. Paste this snippet and press Enter; it copies the list of every signed-in workspace with its token to the clipboard:',
    '',
    `     ${CONSOLE_SNIPPET}`,
    '',
    '  4. In the developer tools open Application (Chrome) or Storage (Firefox) => Cookies => https://app.slack.com',
    '     and copy the value of the cookie named d.',
    '  5. Paste both when asked: first the workspace list, then the d cookie value.',
    '     The d cookie is shared by all workspaces signed in to that browser.',
  ].join('\n')
}
