import type * as v1 from '@agentclientprotocol/sdk/unstable'
import type * as v2 from '@agentclientprotocol/sdk/experimental/v2'
import { resolve } from 'node:path'
import { bashCommand } from '../translate/bash.js'
import type { UpdateOrigin } from '../connection.js'
import { gitPatch } from './git-patch.js'

type V1Update<Kind extends v1.SessionUpdate['sessionUpdate']> = Extract<v1.SessionUpdate, { sessionUpdate: Kind }>
type V1ToolCallUpdate = V1Update<'tool_call'> | V1Update<'tool_call_update'>
export type V1MessageChunk = V1Update<'user_message_chunk' | 'agent_message_chunk' | 'agent_thought_chunk'>
export type V2ToolCallUpdate = v2.ToolCallUpdate & { sessionUpdate: 'tool_call_update' }

/** The `_meta` that src/acp/translate/bash.ts puts on a bash call, which ACP v1 has no fields for. */
type BashTerminalMeta = {
  terminal_info?: { cwd: string }
  terminal_output?: { data: string }
  terminal_exit?: { exit_code: number }
}

export function isMessageChunk(update: v1.SessionUpdate): update is V1MessageChunk {
  return (
    update.sessionUpdate === 'user_message_chunk' ||
    update.sessionUpdate === 'agent_message_chunk' ||
    update.sessionUpdate === 'agent_thought_chunk'
  )
}

/** Translates an update that carries no message. Messages need an ID, which V2Session gives them. */
export function toV2Updates(
  update: Exclude<v1.SessionUpdate, V1MessageChunk>,
  cwd: string,
  { replacesOutput = false }: UpdateOrigin = {}
): v2.SessionUpdate[] {
  switch (update.sessionUpdate) {
    case 'tool_call':
    case 'tool_call_update':
      return [...toTerminalUpdates(update, cwd, replacesOutput), toToolCallUpdate(update, cwd)]

    case 'available_commands_update':
      return [{ sessionUpdate: 'available_commands_update', availableCommands: toV2Commands(update.availableCommands) }]

    case 'config_option_update':
      return [{ sessionUpdate: 'config_option_update', configOptions: toV2ConfigOptions(update.configOptions) }]

    case 'session_info_update': {
      // pi-acp's own `_meta` tells v1 clients whether a turn is running; v2 has state_update for that.
      const { title, updatedAt } = update
      return title === undefined && updatedAt === undefined
        ? []
        : [{ sessionUpdate: 'session_info_update', title, updatedAt }]
    }

    case 'usage_update':
      return [{ sessionUpdate: 'usage_update', used: update.used, size: update.size, cost: update.cost }]

    default:
      // ACP v2 has no modes; the thinking level is a config option too.
      return []
  }
}

/** The text pi's `ctx.ui.notify()` or a failed extension shows, or null for any other update. */
export function toV2Notice(update: V1MessageChunk): v2.SessionUpdate | null {
  const notify = (update._meta?.piAcp as { notify?: { level: string } } | undefined)?.notify
  if (!notify || update.content.type !== 'text') return null
  const [title = '', ...rest] = update.content.text.trim().split('\n')
  if (!title) return null
  const description = rest.join('\n').trim()
  return { sessionUpdate: 'notice', severity: notify.level, title, ...(description ? { description } : {}) }
}

function toTerminalUpdates(update: V1ToolCallUpdate, cwd: string, replacesOutput: boolean): v2.SessionUpdate[] {
  // pi-acp names a bash call's terminal after the call.
  const terminalId = update.toolCallId
  const meta = (update._meta ?? {}) as BashTerminalMeta
  const command = update.kind === 'execute' ? bashCommand(update.rawInput) : undefined
  const updates: v2.SessionUpdate[] = []

  if (meta.terminal_info) {
    // The empty output makes a replayed terminal start over instead of adding to what the client has.
    const output = { data: '' }
    const terminalCwd = resolve(cwd, meta.terminal_info.cwd)
    updates.push({ sessionUpdate: 'terminal_update', terminalId, command, cwd: terminalCwd, output })
  } else if (command) {
    updates.push({ sessionUpdate: 'terminal_update', terminalId, command })
  }
  if (meta.terminal_output) {
    // The output comes from a pipe; a terminal needs a carriage return to go back to the first column.
    const data = Buffer.from(meta.terminal_output.data.replace(/\r?\n/g, '\r\n')).toString('base64')
    updates.push(
      replacesOutput
        ? { sessionUpdate: 'terminal_update', terminalId, output: { data } }
        : { sessionUpdate: 'terminal_output_chunk', terminalId, data }
    )
  }
  if (meta.terminal_exit) {
    const exitStatus = { exitCode: meta.terminal_exit.exit_code }
    updates.push({ sessionUpdate: 'terminal_update', terminalId, exitStatus })
  }
  return updates
}

function toToolCallUpdate(update: V1ToolCallUpdate, cwd: string): V2ToolCallUpdate {
  const { toolCallId, title, kind, status, locations, rawInput, rawOutput } = update
  const content = update.content?.map(item => toV2ToolCallContent(item, cwd))
  return {
    sessionUpdate: 'tool_call_update',
    ...{ toolCallId, title, kind, status, locations, rawInput, rawOutput, content }
  }
}

function toV2ToolCallContent(content: v1.ToolCallContent, cwd: string): v2.ToolCallContent {
  if (content.type !== 'diff') return content as v2.ToolCallContent
  const path = resolve(cwd, content.path)
  const oldText = content.oldText ?? null
  const change: v2.DiffChange =
    oldText === null ? { operation: 'add', path, fileType: 'text' } : { operation: 'modify', path, fileType: 'text' }
  return {
    type: 'diff',
    changes: [change],
    patch: { format: 'git_patch', text: gitPatch(path, oldText, content.newText) }
  }
}

export function toV2Commands(commands: v1.AvailableCommand[]): v2.AvailableCommand[] {
  return commands.map(({ name, description, input }) => ({
    type: 'command',
    name,
    description,
    ...(input ? { input: { type: 'text', hint: input.hint } } : {})
  }))
}

export function toV2ConfigOptions(options: v1.SessionConfigOption[]): v2.SessionConfigOption[] {
  return options.map(({ id, ...option }) => ({ ...option, configId: id }) as v2.SessionConfigOption)
}
