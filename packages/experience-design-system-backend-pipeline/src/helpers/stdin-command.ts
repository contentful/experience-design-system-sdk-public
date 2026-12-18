export const STDIN_COMMAND_RULES =
  'Replace <json> with the JSON on one line inside single quotes; send several lines as several quoted arguments. Inside the JSON write each apostrophe as \\u0027. Run it as this one command only: here-documents, redirects, temporary files, shell variables, cd, node -e and commands joined with ;, && or further pipes are denied.';

export const stdinCommand = (command: string): string => `printf '%s\\n' '<json>' | ${command}`;
