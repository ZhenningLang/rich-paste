// Command line. Importing this file does not read a clipboard; cli/src/entry.ts does, and only the bundle starts there.

import { HELP, parseArgs } from './args.ts'
import { readClipboard } from './clipboard.ts'
import { render, runPaste } from './run.ts'

export async function main(argv: readonly string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): Promise<number> {
  try {
    const options = parseArgs(argv, env)
    if (options.help) {
      process.stdout.write(HELP)
      return 0
    }
    const snapshot = await readClipboard({ pasteboardName: options.pasteboardName, env })
    const result = await runPaste({
      snapshot,
      style: options.style,
      saveDir: options.saveDir,
      longTextBytes: options.longTextBytes,
      imageFormat: options.imageFormat,
      keepDays: options.keepDays,
      locale: options.locale
    })
    process.stdout.write(render(result, options.json))
    return 0
  } catch (error) {
    process.stderr.write(`rich-paste: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}
