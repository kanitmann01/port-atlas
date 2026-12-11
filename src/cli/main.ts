import { createInterface } from 'node:readline'
import { runCli } from './commands.ts'

const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true

const code = await runCli(process.argv.slice(2), {
  cwd: process.cwd(),
  env: process.env,
  stdout: (text) => process.stdout.write(`${text}\n`),
  stderr: (text) => process.stderr.write(`${text}\n`),
  interactive,
  confirm: async (question) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    const answer = await new Promise<string>((resolve) => rl.question(question, resolve))
    rl.close()
    return /^y(es)?$/i.test(answer.trim())
  },
})
process.exitCode = code
