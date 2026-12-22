import { readCommand } from './read-command.js';

const { stdout, stderr, exitCode } = readCommand(process.argv.slice(2));
process.stdout.write(stdout);
process.stderr.write(stderr);
process.exitCode = exitCode;
