import { countTokens } from 'gpt-tokenizer/encoding/o200k_base'

// Defer tokenization until the measured round ends. Never persist payloads.
export function collectCommands() {
  const pending = []
  return {
    async measure(scenario, input, invoke, responseText, expectedError = false) {
      const item = { scenario, input, output: '', failed: false }
      pending.push(item)
      try {
        const result = await invoke()
        item.output = responseText(result)
        item.failed = Boolean(result.isError) !== expectedError
        return result
      } catch (error) {
        item.output = String(error.stderr || error.message || '')
        item.failed = true
        throw error
      }
    },
    finish() {
      const groups = {}
      for (const { scenario, input, output, failed } of pending) {
        const row = (groups[scenario] ??= { commands: 0, failed: 0, input: 0, output: 0 })
        row.commands++
        row.failed += Number(failed)
        row.input += countTokens(input)
        row.output += countTokens(output)
      }
      pending.length = 0
      return groups
    },
  }
}
