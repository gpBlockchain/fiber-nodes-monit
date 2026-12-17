import { parseOptions, usage, UsageError } from './options'
import { run } from './report'
import { readHistory } from './history'

try {
  const args = process.argv.slice(2)
  if (args[0] === 'history' && !args.includes('--help') && !args.includes('-h')) {
    const { output, pretty } = await readHistory(args.slice(1)).catch(() => {
      throw new UsageError('Cannot read inspection history. Check the archive, hash and FIBER_HISTORY_KEY.')
    })
    process.stdout.write(JSON.stringify(output, null, pretty ? 2 : undefined) + '\n')
  } else {
    const options = parseOptions(args)
    if (options) {
      const { output, exitCode } = await run(options)
      process.stdout.write(JSON.stringify(output, null, options.pretty ? 2 : undefined) + '\n')
      process.exitCode = exitCode
    } else {
      process.stdout.write(usage)
    }
  }
} catch (err) {
  const invalid = err instanceof UsageError
  const error = invalid ? err.message : 'Unexpected monitoring failure'
  process.stderr.write(JSON.stringify({ schemaVersion: 1, status: 'failed', error }) + '\n')
  process.exitCode = invalid ? 2 : 1
}
