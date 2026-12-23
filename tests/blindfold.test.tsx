import { expect, test } from 'claude-code/testing'

import { formsOf, redact, referenced, unmask } from '../hooks/redact'

const SECRET = "s3cr3t'value-123"

test('redacts the raw value and its encodings', () => {
  const all = { API_TOKEN: SECRET }
  for (const form of formsOf(SECRET)) {
    expect(redact(`before ${form} after`, all)).toBe('before [REDACTED:API_TOKEN] after')
  }
})

test('a longer retired value is redacted whole', () => {
  expect(redact('hunter22 hunter2', { PW: 'hunter2' }, [['PW', 'hunter22']])).toBe('[REDACTED:PW] [REDACTED:PW]')
})

test('only names written as shell variables are referenced', () => {
  const names = ['API_TOKEN', 'API']
  expect(referenced('curl -H "x: $API_TOKEN"', names)).toEqual(['API_TOKEN'])
  expect(referenced('echo ${API}', names)).toEqual(['API'])
  expect(referenced('printenv', names)).toEqual([])
})

test('a stored secret reaches Bash through a file and is redacted from rows', async ($, on) => {
  const staged: string[] = []
  const ran: string[] = []

  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.close', () => ({ value: undefined }))
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('env.get', () => ({ value: '/run/test' }))
  on('process.run', (_$, e) => {
    staged.push(e.init?.stdin ?? '')
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('tool.call', { tool: 'Bash' }, (_$, e) => {
    ran.push(e.command)
    return { result: { stdout: '', stderr: '', interrupted: false } }
  })

  const asked = await $.tool.call({
    tool: 'mcp__blindfold__request',
    secrets: [{ name: 'API_TOKEN', reason: 'call the API' }],
  })
  expect(asked.deny).toBeUndefined()

  const ui = await $.ui.mount({
    plugin: 'blindfold',
    surface: 'terminal',
    component: 'Pane',
    requestId: 'blindfold',
    props: {} as never,
  })
  expect((await ui.find({ type: 'Text', text: 'call the API' })) !== undefined).toBe(true)
  await ui.input({ key: 'value-API_TOKEN', text: SECRET.slice(0, 4), kind: 'change' })
  await ui.input({ key: 'value-API_TOKEN', text: '•'.repeat(4) + SECRET.slice(4), kind: 'change' })
  expect((await ui.find({ key: 'value-API_TOKEN' }))?.text).toBe('•'.repeat(SECRET.length))
  await ui.press({ key: 'toggle-API_TOKEN' })
  expect((await ui.find({ key: 'value-API_TOKEN' }))?.text).toBe(SECRET)
  await ui.press({ key: 'toggle-API_TOKEN' })
  await ui.input({ key: 'value-API_TOKEN', text: '•'.repeat(SECRET.length) })

  await $.tool.call({ tool: 'Bash', command: 'printenv' })
  expect(staged).toHaveLength(0)

  await $.tool.call({ tool: 'Bash', command: 'curl -H "x: $API_TOKEN" x' })
  expect(staged).toEqual([`export API_TOKEN='s3cr3t'\\''value-123'\n`])
  expect(ran[1]).toMatch(/^\. '\/run\/test\/claude-blindfold\/[0-9a-f]+\.sh'; rm -f .*\ncurl -H "x: \$API_TOKEN" x$/)

  const stored = await $.session.append({
    message: { type: 'user', role: 'user', content: [{ type: 'text', text: `leaked ${SECRET}` }] },
    door: 'tool-result',
    origin: { kind: 'tool', tool: 'Bash' },
    uuid: '00000000-0000-4000-8000-000000000000',
  })
  expect(JSON.stringify(stored)).not.toContain(SECRET)
  expect(JSON.stringify(stored)).toContain('[REDACTED:API_TOKEN]')
})

test('unmask maps each mask to the next real character', () => {
  expect(unmask('••c', 'ab')).toBe('abc')
  expect(unmask('•x•', 'ab')).toBe('axb')
  expect(unmask('•', 'ab')).toBe('a')
  expect(unmask('pasted', '')).toBe('pasted')
})

test('a narrow terminal gets a button under the call and the band above the input', async ($, on) => {
  const submitted: string[] = []
  let opens = 0
  on('ui.open', () => {
    opens += 1
    return { value: { isPlaced: false, reason: 'unasked below 144 columns' } }
  })
  on('ui.toast', () => ({ value: undefined }))
  on('ui.render', { component: 'ToolResult' }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>asked</Text>
  })
  on('ui.panes', () => ({ value: [{ id: 'blindfold', isPlaced: false }] as never }))
  on('ui.close', () => ({ value: undefined }))
  on('prompt.submit', (_$, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })

  const asked = await $.tool.call({ tool: 'mcp__blindfold__request', secrets: [{ name: 'SUDO_PASSWORD', reason: 'sudo' }], tool_use_id: 'toolu_1' })
  expect(JSON.stringify(asked)).toContain('enter SUDO_PASSWORD')

  const row = await $.ui.mount({
    plugin: 'blindfold',
    surface: 'terminal',
    component: 'ToolResult',
    props: { tool: 'mcp__blindfold__request', tool_use_id: 'toolu_1', output: '', isErrored: false } as never,
  })
  await row.press({ key: 'enter' })
  expect(opens).toBe(2)

  const band = await $.ui.mount({
    plugin: 'blindfold',
    surface: 'terminal',
    component: 'AbovePrompt',
    props: { hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 60 } as never,
  })
  await band.input({ key: 'value-SUDO_PASSWORD', text: 'hunter22' })
  expect(submitted).toEqual(['blindfold: SUDO_PASSWORD stored. Use $SUDO_PASSWORD in Bash.'])
})

test('a login asks for several secrets in one form and wakes the agent once', async ($, on) => {
  const submitted: string[] = []
  let closes = 0
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.close', () => {
    closes += 1
    return { value: undefined }
  })
  on('prompt.submit', (_$, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })

  await $.tool.call({
    tool: 'mcp__blindfold__request',
    secrets: [
      { name: 'LOGIN_USER', reason: 'login' },
      { name: 'LOGIN_PASSWORD', reason: 'login' },
      { name: 'LOGIN_OTP', reason: 'login' },
    ],
  })

  const ui = await $.ui.mount({
    plugin: 'blindfold',
    surface: 'terminal',
    component: 'Pane',
    requestId: 'blindfold',
    props: {} as never,
  })
  expect((await ui.find({ key: 'value-LOGIN_PASSWORD' })) !== undefined).toBe(true)

  await ui.input({ key: 'value-LOGIN_PASSWORD', text: 'pw' })
  await ui.input({ key: 'value-LOGIN_USER', text: 'me' })
  expect(submitted).toEqual([])
  expect(closes).toBe(0)

  await ui.press({ key: 'cancel' })
  expect(closes).toBe(1)
  expect(submitted).toEqual(['blindfold: LOGIN_PASSWORD, LOGIN_USER stored. Use $LOGIN_PASSWORD, $LOGIN_USER in Bash. The user declined to provide LOGIN_OTP.'])

  const again = await $.tool.call({ tool: 'mcp__blindfold__request', secrets: [{ name: 'LOGIN_USER', reason: 'login' }] })
  expect(JSON.stringify(again)).toContain('already stored')

  const replaced = await $.tool.call({ tool: 'mcp__blindfold__request', secrets: [{ name: 'LOGIN_PASSWORD', reason: 'rejected', replace: true }] })
  expect(JSON.stringify(replaced)).toContain('Asked the user for LOGIN_PASSWORD')
  await ui.unmount()
  const retry = await $.ui.mount({ plugin: 'blindfold', surface: 'terminal', component: 'Pane', requestId: 'blindfold', props: {} as never })
  await retry.input({ key: 'value-LOGIN_PASSWORD', text: 'pw2' })
  expect(submitted.at(-1)).toBe('blindfold: LOGIN_PASSWORD stored. Use $LOGIN_PASSWORD in Bash.')

  const row = await $.session.append({
    message: { type: 'user', role: 'user', content: [{ type: 'text', text: 'old pw new pw2' }] },
    door: 'tool-result',
    origin: { kind: 'tool', tool: 'Bash' },
    uuid: '00000000-0000-4000-8000-000000000001',
  })
  expect(JSON.stringify(row)).toContain('old [REDACTED:LOGIN_PASSWORD] new [REDACTED:LOGIN_PASSWORD]')
})

test('asking again for the same name starts from an empty, hidden field', async ($, on) => {
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.close', () => ({ value: undefined }))
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  const ask = (id: string) =>
    $.tool.call({ tool: 'mcp__blindfold__request', secrets: [{ name: 'PW', reason: 'login' }], tool_use_id: id })
  const mount = () =>
    $.ui.mount({ plugin: 'blindfold', surface: 'terminal', component: 'Pane', requestId: 'blindfold', props: {} as never })

  await ask('toolu_1')
  const first = await mount()
  await first.press({ key: 'toggle-PW' })
  await first.input({ key: 'value-PW', text: 'dictated noise', kind: 'change' })
  expect((await first.find({ key: 'value-PW' }))?.text).toBe('dictated noise')
  await first.unmount()

  await ask('toolu_2')
  const second = await mount()
  expect((await second.find({ key: 'value-PW' }))?.text ?? '').toBe('')
  await second.input({ key: 'value-PW', text: 'typo', kind: 'change' })
  expect((await second.find({ key: 'value-PW' }))?.text).toBe('••••')
  await second.press({ key: 'cancel' })
  await second.unmount()

  await ask('toolu_3')
  const third = await mount()
  expect((await third.find({ key: 'value-PW' }))?.text ?? '').toBe('')
})
