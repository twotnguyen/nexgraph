// Tải model Whisper small INT8 (CTranslate2) vào apps/desktop/build-resources/whisper/small/
// để electron-builder chép vào resources/models/whisper. Kiểm SHA-256 từng tệp (whisper-small.json),
// tệp sai bị xoá và thoát khác 0; chạy lại thì bỏ qua tệp đã đúng hash (idempotent).
//
//   node scripts/fetch-whisper-model.mjs [--out <thư mục>] [--config <whisper-small.json>]
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WHISPER_SMALL_CONFIG, fetchWhisperModel, loadWhisperSmall } from './whisper-model.mjs'

const DEFAULT_OUT = fileURLToPath(new URL('../build-resources/whisper', import.meta.url))
const usage = 'Cách dùng: node scripts/fetch-whisper-model.mjs [--out <thư mục>] [--config <tệp ghim JSON>]'

function parseArgs(argv) {
  const options = { out: DEFAULT_OUT, config: WHISPER_SMALL_CONFIG }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') options.out = resolve(argv[++i])
    else if (arg === '--config') options.config = resolve(argv[++i])
    else if (arg === '--help' || arg === '-h') {
      console.log(usage)
      process.exit(0)
    } else throw new Error(`Tham số lạ: ${arg}\n${usage}`)
  }
  return options
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  await fetchWhisperModel({ config: loadWhisperSmall(options.config), out: options.out })
}

main().catch((error) => {
  console.error(`fetch-whisper-model: ${error.message}`)
  process.exitCode = 1
})
