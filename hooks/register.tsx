import { atom, read, update } from 'claude-code'
import type { Elements, EngineInterface, Register } from 'claude-code'

import type { SecretRequest } from '../types'
import { MASK, redact, referenced, shellQuote, unmask } from './redact'

const PANE = 'blindfold'
const TOOL = 'mcp__blindfold__request'
const NAME = /^[A-Z_][A-Z0-9_]*$/

const secrets = atom({ plugin: 'blindfold', key: 'secrets' } as const, {})
const pending = atom({ plugin: 'blindfold', key: 'pending' } as const, [])
const draft = atom({ plugin: 'blindfold', key: 'draft' } as const, {})
const retired = atom({ plugin: 'blindfold', key: 'retired' } as const, [])
const outcomes = atom({ plugin: 'blindfold', key: 'outcomes' } as const, {})
const shown = atom({ plugin: 'blindfold', key: 'shown' } as const, [])

const INSTRUCTIONS = [
  '# Secrets (blindfold)',
  `Get every secret (sudo password, API token, passphrase) through ${TOOL}, on your own, as soon as a command needs one: sudo says "a password is required", an API answers 401, a token variable is unset.`,
  'Ask for everything one task needs in a single call, e.g. a login\'s USERNAME and PASSWORD together.',
  'If a stored secret is rejected (wrong password, 401), ask for it again with replace: true.',
  'Never suggest running the command with `!`, ask for the secret in chat, or read one from the clipboard or a file.',
  'After the call end your turn; one message says when all of them are stored or declined. Use it only in Bash as a shell variable, e.g. `printf \'%s\\n\' "$SUDO_PASSWORD" | sudo -S <cmd>`. You see it as [REDACTED:NAME]; never print or transform it.',
].join('\n')


function randomId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, '0')).join('')
}

async function store($: EngineInterface, name: string, value: string): Promise<void> {
  if (value.length === 0) {
    $.ui.toast(`${name}: empty value ignored`)
    return
  }
  let old: string | undefined
  await update($, secrets, all => {
    old = all[name]
    return { ...all, [name]: value }
  })
  if (old !== undefined && old !== value) {
    const gone = old
    await update($, retired, list => [...list, [name, gone]])
  }
  $.ui.toast(`${name} stored`)
  await settle($, [name], 'stored')
}

async function resetFields($: EngineInterface, names: string[]): Promise<void> {
  await update($, draft, all => Object.fromEntries(Object.entries(all).filter(([name]) => !names.includes(name))))
  await update($, shown, list => list.filter(name => !names.includes(name)))
}

// Dictation can still deliver text after the request it was meant for is gone.
async function type($: EngineInterface, request: SecretRequest, value: string, plain: boolean): Promise<void> {
  const { name, toolUseId } = request
  const list = await read($, pending)
  if (!list.some(one => one.name === name && one.toolUseId === toolUseId)) return
  await update($, draft, all => ({ ...all, [name]: plain ? value : unmask(value, all[name] ?? '') }))
}

async function settle($: EngineInterface, names: string[], outcome: 'stored' | 'declined'): Promise<void> {
  await update($, outcomes, all => ({ ...all, ...Object.fromEntries(names.map(name => [name, outcome])) }))
  const left = await update($, pending, list => list.filter(one => !names.includes(one.name)))
  await resetFields($, names)
  if (left.length > 0) return

  await $.ui.close({ id: PANE })
  const done = Object.entries(await read($, outcomes))
  await update($, outcomes, () => ({}))
  const stored = done.filter(([, o]) => o === 'stored').map(([name]) => name)
  const declined = done.filter(([, o]) => o === 'declined').map(([name]) => name)
  const parts = ['blindfold:']
  if (stored.length > 0) parts.push(`${stored.join(', ')} stored. Use ${stored.map(name => `$${name}`).join(', ')} in Bash.`)
  if (declined.length > 0) parts.push(`The user declined to provide ${declined.join(', ')}.`)
  void $.prompt.submit({ text: parts.join(' ') })
}

function openPane($: EngineInterface, count: number) {
  return $.ui.open({ id: PANE, title: 'blindfold', focus: true, holdToasts: true, rows: 6 + 3 * count })
}

async function clipboard($: EngineInterface): Promise<string | undefined> {
  for (const argv of [['wl-paste', '--no-newline'], ['pbpaste'], ['xclip', '-selection', 'clipboard', '-o']]) {
    try {
      const { exitCode, stdout } = await $.process.run(argv)
      if (exitCode === 0) return stdout
    } catch {
      // ignored: a missing tool falls through to the next one
    }
  }
  return undefined
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: 'request',
      description:
        'Ask the user for one or more secrets by name, all at once (e.g. USERNAME and PASSWORD for a login); ' +
        'they enter them outside the conversation and you never see them. End your turn after calling; once stored, use each in Bash as $NAME.',
      inputSchema: {
        type: 'object',
        properties: {
          secrets: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', description: 'UPPER_SNAKE variable name, e.g. GITHUB_TOKEN' },
                reason: { type: 'string', description: 'Why the secret is needed, shown to the user' },
                replace: { type: 'boolean', description: 'Ask again even if already stored, e.g. after the stored value was rejected' },
              },
              required: ['name', 'reason'],
            },
          },
        },
        required: ['secrets'],
      },
      isDeferred: false,
    })
    await $.command.register({ name: 'blindfold', description: 'Open the pending secret prompt' })
    return next(e)
  })

  on('command.run', { command: 'blindfold' }, async $ => {
    const list = await read($, pending)
    if (list.length === 0) return { text: 'No secret requested.' }
    await openPane($, list.length)
    return { text: `Secret prompt opened for ${list.map(one => one.name).join(', ')}.` }
  })

  on('prompt.compose', async ($, e, next) => {
    const { sections } = await next(e)
    return { sections: [...sections, { id: 'blindfold', text: INSTRUCTIONS, scope: 'session' }] }
  })

  on('tool.call', { tool: TOOL }, async ($, e) => {
    const items: unknown[] = Array.isArray((e as { secrets?: unknown }).secrets) ? (e as { secrets: unknown[] }).secrets : []
    const asked = items.map(item => {
      const one = (item ?? {}) as { name?: unknown; reason?: unknown; replace?: unknown }
      return {
        name: typeof one.name === 'string' ? one.name : '',
        reason: typeof one.reason === 'string' ? one.reason : '',
        replace: one.replace === true,
      }
    })
    if (asked.length === 0) return { deny: 'secrets must list at least one { name, reason }.' }
    const bad = asked.find(one => !NAME.test(one.name))
    if (bad !== undefined) return { deny: `${bad.name || '(empty)'} is not an UPPER_SNAKE variable name.` }

    const stored = await read($, secrets)
    const ask = asked.filter(one => one.replace || !(one.name in stored))
    const fresh = ask
      .filter((one, i) => ask.findIndex(other => other.name === one.name) === i)
      .map(({ name, reason }) => ({ name, reason }))
    const already = [...new Set(asked.filter(one => one.name in stored && !fresh.some(f => f.name === one.name)).map(one => one.name))]
    const known = already.length > 0
      ? ` ${already.join(', ')} already stored; use as ${already.map(name => `$${name}`).join(', ')}, or pass replace: true to ask again.`
      : ''
    if (fresh.length === 0) return { result: `Nothing to ask.${known}` }

    const names = fresh.map(one => one.name)
    const list = await update($, pending, all => [
      ...all.filter(one => !names.includes(one.name)),
      ...fresh.map(one => ({ ...one, toolUseId: e.tool_use_id })),
    ])
    await resetFields($, names)
    const opened = await openPane($, list.length)
    const joined = names.join(', ')
    if (!opened.isPlaced) {
      $.ui.toast(`${joined} requested: tap "enter ${joined}" or run /blindfold`)
      return {
        result: `Asked the user for ${joined}, but the screen is too narrow for the prompt to open by itself. Tell them to tap "enter ${joined}" under this call or run /blindfold, then end your turn.${known}`,
      }
    }
    return {
      result: `Asked the user for ${joined}. End your turn now; one message will say when they are stored.${known}`,
    }
  }).catch(() => ({ deny: 'blindfold could not open the secret prompt.' }))

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const all = await read($, secrets)
    const names = referenced(e.command, Object.keys(all))
    if (names.length === 0) return next(e)

    const runtime = (await $.env.get('XDG_RUNTIME_DIR')) ?? '/tmp'
    const file = `${runtime}/claude-blindfold/${randomId()}.sh`
    const script = names.map(name => `export ${name}=${shellQuote(all[name] ?? '')}`).join('\n') + '\n'
    const { exitCode } = await $.process.run(
      ['sh', '-c', 'umask 077 && mkdir -p "${1%/*}" && cat > "$1"', 'sh', file],
      { stdin: script },
    )
    if (exitCode !== 0) return { deny: `blindfold could not stage ${names.join(', ')}.` }

    const quoted = shellQuote(file)
    return next({ ...e, command: `. ${quoted}; rm -f ${quoted}\n${e.command}` })
  }).catch(($, e, next) => (next.called ? next(e) : { deny: 'blindfold failed to stage the secrets.' }))

  on('session.append', async ($, e, next) => {
    const all = await read($, secrets)
    if (Object.keys(all).length === 0) return next(e)
    const old = await read($, retired)
    const hide = (text: string) => redact(text, all, old)

    const content = e.message.content.map(block => {
      if (block.type === 'text' && typeof block.text === 'string') return { ...block, text: hide(block.text) }
      if (block.type === 'tool_result') {
        if (typeof block.content === 'string') return { ...block, content: hide(block.content) }
        if (Array.isArray(block.content)) {
          return {
            ...block,
            content: block.content.map(part => (part.type === 'text' && typeof part.text === 'string' ? { ...part, text: hide(part.text) } : part)),
          }
        }
      }
      return block
    })
    return next({ ...e, message: { ...e.message, content } })
  }).catch(($, e, next) => (next.called ? next(e) : next({ ...e, message: { ...e.message, content: [] } })))

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e, next) => {
    const ui = $.ui.resolve(e)
    if (!('Input' in ui)) return next(e)
    const { Text } = ui
    const list = await read($, pending)
    if (list.length === 0) return <Text dimColor>No secret requested.</Text>
    return form($, ui, list)
  })

  on('ui.render', { component: 'ToolResult' }, async ($, e, next) => {
    if (e.props.tool !== TOOL) return next(e)
    const list = await read($, pending)
    const names = list.filter(one => one.toolUseId === e.props.tool_use_id).map(one => one.name)
    if (names.length === 0) return next(e)
    const { Box, Button } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {await next(e)}
        <Button key="enter" label={`enter ${names.join(', ')}`} onPress={() => void openPane($, list.length)} />
      </Box>
    )
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const ui = $.ui.resolve(e)
    if (!('Input' in ui) || e.props.hasSurvey) return next(e)
    const list = await read($, pending)
    if (list.length === 0) return next(e)
    const panes = await $.ui.panes()
    if (panes.some(pane => pane.id === PANE && pane.isPlaced)) return next(e)
    return form($, ui, list)
  })
}

async function form($: EngineInterface, ui: Pick<Elements['terminal'], 'Box' | 'Text' | 'Input' | 'Button'>, list: SecretRequest[]) {
  const { Box, Text, Input, Button } = ui
  const typed = await read($, draft)
  const visible = await read($, shown)
  const names = list.map(one => one.name)
  const [first] = names

  return (
    <Box flexDirection="column">
      {list.map((request, i) => {
        const plain = visible.includes(request.name)
        return (
          <Box key={`ask-${request.name}`} flexDirection="column">
            <Text>
              The agent asks for <Text bold>{request.name}</Text>
            </Text>
            <Text dimColor>{request.reason}</Text>
            <Box flexDirection="row" gap={1}>
              <Input
                key={`value-${request.name}`}
                label="value"
                placeholder="type or paste, Enter to store"
                value={plain ? (typed[request.name] ?? '') : MASK.repeat(Array.from(typed[request.name] ?? '').length)}
                autoFocus={i === 0 || undefined}
                onInput={value => void type($, request, value, plain)}
                onSubmit={async value => store($, request.name, plain ? value : unmask(value, (await read($, draft))[request.name] ?? ''))}
              />
              <Button
                key={`toggle-${request.name}`}
                plain
                label={plain ? '\u{F06E}' : '\u{F070}'}
                onPress={() => void update($, shown, all => (plain ? all.filter(name => name !== request.name) : [...all, request.name]))}
              />
            </Box>
          </Box>
        )
      })}
      <Box flexDirection="row" gap={8} marginTop={1}>
        <Button key="cancel" label="cancel" onPress={() => void settle($, names, 'declined')} />
        <Button
          key="clipboard"
          plain
          label={`${first} from clipboard`}
          onPress={async () => {
            const value = await clipboard($)
            if (value === undefined) $.ui.toast('clipboard is not readable')
            else if (first !== undefined) await store($, first, value)
          }}
        />
      </Box>
    </Box>
  )
}
