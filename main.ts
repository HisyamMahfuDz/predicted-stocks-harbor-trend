// Sandbox entrypoint for predicted-stocks-week-01 (Node 22, stdlib only).
// The make.fun sandbox is offline with env_secrets: false; the only scored
// output is PREDICTED.json, copied from the repository root to /output.
// The live bot (bot.mjs) runs on the entrant's own machine.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
try {
  copyFileSync(join(botDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
  console.log('PREDICTED.json copied to output');
} catch (err) {
  console.error(`PREDICTED.json copy failed: ${(err as Error).message}`);
  process.exit(1);
}
