// Bundle entry only. Tests import main.ts and must not read a clipboard just by loading it.
import { main } from './main.ts'

main().then(code => {
  process.exitCode = code
})
