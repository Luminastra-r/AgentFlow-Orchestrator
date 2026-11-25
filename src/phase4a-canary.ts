import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runLiveCanary } from './application/canary/live-canary.js';

const file = process.argv[2], executeLive = process.argv.includes('--execute-live'), executeLocal = process.argv.includes('--execute-local');
if (!file) {
  console.error('Usage: node dist/src/phase4a-canary.js <canary-config.json> [--execute-live | --execute-local]');
  process.exitCode = 1;
} else {
  try {
    const config = JSON.parse(readFileSync(resolve(file), 'utf8')) as { execute?: unknown; channel?: unknown };
    if (config.execute === true) {
      if (config.channel === 'LOCAL_PROVIDER_TEST' && !executeLocal)
        throw new Error('Local provider execution requires both config.execute=true and the explicit --execute-local flag');
      if (config.channel !== 'LOCAL_PROVIDER_TEST' && !executeLive)
        throw new Error('Paid live execution requires both config.execute=true and the explicit --execute-live flag');
    }
    const result = await runLiveCanary(config);
    console.log(JSON.stringify(result, null, 2));
  }
  catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
