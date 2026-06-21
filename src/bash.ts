import { exec } from 'node:child_process';
import { promisify } from 'node:util';

const execAsync = promisify(exec);

const MAX_OUTPUT_CHARS = 16_000;
const BASH_TIMEOUT_MS = 30_000;

export type BashResult = {
  cwd: string;
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  truncated?: boolean;
};

function truncate(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_OUTPUT_CHARS) {
    return { text, truncated: false };
  }

  return {
    text: `${text.slice(0, MAX_OUTPUT_CHARS)}\n…output truncated`,
    truncated: true,
  };
}

export async function runBash(command: string, cwd: string): Promise<BashResult> {
  try {
    const { stdout, stderr } = await execAsync(command, {
      cwd,
      timeout: BASH_TIMEOUT_MS,
      maxBuffer: MAX_OUTPUT_CHARS * 2,
      env: process.env,
    });

    const out = truncate(stdout ?? '');
    const err = truncate(stderr ?? '');

    return {
      cwd,
      command,
      exitCode: 0,
      stdout: out.text,
      stderr: err.text,
      truncated: out.truncated || err.truncated ? true : undefined,
    };
  } catch (error) {
    const execError = error as Error & {
      code?: number | string;
      stdout?: string;
      stderr?: string;
    };

    const out = truncate(execError.stdout ?? '');
    const err = truncate(execError.stderr ?? execError.message);

    return {
      cwd,
      command,
      exitCode: typeof execError.code === 'number' ? execError.code : 1,
      stdout: out.text,
      stderr: err.text,
      truncated: out.truncated || err.truncated ? true : undefined,
    };
  }
}
