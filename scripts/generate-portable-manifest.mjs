import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generatePortableManifestBundle } from './generate-portable-manifest-lib.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, '..');

async function main() {
  const result = await generatePortableManifestBundle({ repoRoot });

  console.log(`[portable] generated ${result.outputRoot}`);
  console.log(`[portable] app version: ${result.appVersion}`);
  console.log(`[portable] openclaw version: ${result.openClawVersion}`);
}

main().catch((error) => {
  console.error('[portable] failed to generate latest bundle:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
