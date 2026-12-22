import { readCommand } from './read-command.js';

process.exitCode = readCommand(process.argv.slice(2), {
  write: ({ stdout, stderr }) => {
    process.stdout.write(stdout);
    process.stderr.write(stderr);
  },
}).exitCode;
