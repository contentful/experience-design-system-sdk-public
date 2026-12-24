import type { Command } from 'commander';
import { readCommand } from '@contentful/experience-design-system-backend-pipeline';

export function registerReadCommand(program: Command): void {
  program
    .command('read', { hidden: true })
    .description('Run one read operation of the import read tool against a session')
    .helpOption(false)
    .allowUnknownOption()
    .allowExcessArguments()
    .argument('[args...]')
    .option('--session <id>', 'Session to read; defaults to EDS_SESSION_ID')
    .action((args: string[], options: { session?: string }) => {
      if (options.session) process.env.EDS_SESSION_ID = options.session;
      process.exitCode = readCommand(args, {
        write: ({ stdout, stderr }) => {
          process.stdout.write(stdout);
          process.stderr.write(stderr);
        },
      }).exitCode;
    });
}
