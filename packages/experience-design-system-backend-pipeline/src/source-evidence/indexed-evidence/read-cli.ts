import { runEvidenceReader } from './read.js';

try {
  process.stdout.write(JSON.stringify(runEvidenceReader(process.argv.slice(2))) + '\n');
} catch (error) {
  process.stderr.write(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }) + '\n');
  process.exitCode = 1;
}
