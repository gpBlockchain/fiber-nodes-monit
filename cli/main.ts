import { parseOptions, usage, UsageError } from './options'
import { run } from './report'

try {
  const options = parseOptions(process.argv.slice(2))
  if (options) {
    const { output, exitCode } = await run(options)
    process.stdout.write(JSON.stringify(output, null, options.pretty ? 2 : undefined) + '\n')
    process.exitCode = exitCode
  } else {
    process.stdout.write(usage)
  }
} catch (err) {
  const invalid = err instanceof UsageError
  const error = invalid ? err.message : 'Unexpected monitoring failure'
  process.stderr.write(JSON.stringify({ schemaVersion: 1, status: 'failed', error }) + '\n')
  process.exitCode = invalid ? 2 : 1
}
