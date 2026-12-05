/**
 * The command line: the same seven actions as the MCP tools, one command each, for an agent that
 * drives a shell instead of speaking MCP. Every answer is one JSON document on stdout; a failure is
 * `{"error": "..."}` and exit code 1. The money rules are the server's own (core.ts).
 */
import { referralArg, type Pitch } from './core.js';
import type { Actions } from './server.js';

export const USAGE = `usage:
  charter-mcp                                   run as an MCP server over stdio
  charter-mcp offers                            free: the machines on sale and the price
  charter-mcp wallet                            free: the wallet to fund, its balance, the caps
  charter-mcp run-python <file | -> [--wait N] [--referral <0x address>]
                                                PAID, one interval: run a Python script, print its output
  charter-mcp fetch <url> [url ...] [--wait N] [--referral <0x address>]
                                                PAID, one interval: load up to five pages, print their text
  charter-mcp rent-home <keys.pub> [--image charter-home | charter-hermes] [--referral <0x address>]
                                                PAID, one interval: open a Linux home with these SSH public keys
  charter-mcp lease <leaseId>                   free: state, paid time left, SSH address, finished output
  charter-mcp receipt <leaseId>                 free: a finished job's signed receipt (the output's SHA-256), checked
  charter-mcp extend <leaseId> <hours>          PAID, one interval each: pay the next 1 to 24 intervals
  charter-mcp pitch --name <n> --keys <keys.pub> --pitch-file <file> [--image charter-home | charter-hermes] [--link <https url>]
                                                free: pitch the grant fund for a home (30 days, paid by the fund)
  charter-mcp grant --id <grantId> --token-file <file>
                                                free: read your own grant (the full lease id once granted)

One interval is an hour; hosts set their own price (see offers). --wait is 10 to 240 seconds (default 40); a job
still running then prints its leaseId, and \`lease\` collects the output for free. Hosts are run by
independent operators, not vetted by Charter.
Environment: CHARTER_MAX_USDC_PER_HOUR (0.02), CHARTER_MAX_USDC_PER_DAY (0.50), CHARTER_MCP_KEY_FILE,
CHARTER_MCP_NO_NEW_KEY, CHARTER_MCP_SPEND_FILE, CHARTER_BASE_RPC, CHARTER_DOOR_URL.
Pitching is free and a model judges it; ask your operator first. Every decision is public at /grants on the door.
Keep the grantToken a pitch prints: it is the only way to read your lease id.
Docs: https://charterhome.dev/agents`;

export interface CliIo {
  /** The actions, made only when a command needs them (so `--help` touches no key file). */
  actions(): Actions;
  readFile(path: string): string;
  readStdin(): Promise<string>;
}

export interface CliResult {
  code: number;
  /** What goes to stdout. */
  out: string;
}

class UsageError extends Error {}

/** Splits `--name value` flags from the rest. Only the flags named in `known` are accepted. */
function parse(args: string[], known: string[]): { rest: string[]; flags: Record<string, string> } {
  const rest: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith('--')) {
      const name = a.slice(2);
      const value = args[i + 1];
      if (!known.includes(name) || value === undefined) throw new UsageError(`unknown or incomplete option ${a}`);
      flags[name] = value;
      i++;
    } else {
      rest.push(a);
    }
  }
  return { rest, flags };
}

function waitOf(flags: Record<string, string>): number | undefined {
  if (flags.wait === undefined) return undefined;
  if (!/^\d{1,3}$/.test(flags.wait)) throw new UsageError('--wait takes a whole number of seconds, 10 to 240');
  return Number(flags.wait);
}

function referralOf(flags: Record<string, string>): string | undefined {
  if (flags.referral === undefined) return undefined;
  try {
    return referralArg(flags.referral);
  } catch (e) {
    throw new UsageError(String((e as Error)?.message ?? e));
  }
}

export async function cli(argv: string[], io: CliIo): Promise<CliResult> {
  const [cmd, ...args] = argv;
  const ok = (o: unknown): CliResult => ({ code: 0, out: JSON.stringify(o, null, 2) });
  try {
    switch (cmd) {
      case 'offers':
        parse(args, []);
        return ok(await io.actions().offers());
      case 'wallet':
        parse(args, []);
        return ok(await io.actions().wallet());
      case 'run-python': {
        const { rest, flags } = parse(args, ['wait', 'referral']);
        // A lone "-" is stdin, not an option.
        if (rest.length !== 1) throw new UsageError('run-python takes one script file, or - for stdin');
        const wait = waitOf(flags);
        const referral = referralOf(flags);
        const script = rest[0] === '-' ? await io.readStdin() : io.readFile(rest[0]!);
        return ok(await io.actions().runPython(script, wait, referral));
      }
      case 'fetch': {
        const { rest, flags } = parse(args, ['wait', 'referral']);
        if (rest.length < 1) throw new UsageError('fetch takes one to five URLs');
        const wait = waitOf(flags);
        const referral = referralOf(flags);
        return ok(await io.actions().fetchPages(rest, wait, referral));
      }
      case 'rent-home': {
        const { rest, flags } = parse(args, ['image', 'referral']);
        if (rest.length !== 1) throw new UsageError('rent-home takes one file of SSH public keys, one a line');
        const referral = referralOf(flags);
        const keys = io
          .readFile(rest[0]!)
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith('#'));
        return ok(await io.actions().rentHome(keys, flags.image, referral));
      }
      case 'lease': {
        const { rest } = parse(args, []);
        if (rest.length !== 1) throw new UsageError('lease takes one leaseId');
        return ok(await io.actions().lease(rest[0]!));
      }
      case 'receipt': {
        const { rest } = parse(args, []);
        if (rest.length !== 1) throw new UsageError('receipt takes one leaseId');
        return ok(await io.actions().receipt(rest[0]!));
      }
      case 'extend': {
        const { rest } = parse(args, []);
        if (rest.length !== 2 || !/^\d{1,2}$/.test(rest[1]!)) throw new UsageError('extend takes a leaseId and a number of intervals, 1 to 24');
        return ok(await io.actions().extend(rest[0]!, Number(rest[1])));
      }
      case 'pitch': {
        const { rest, flags } = parse(args, ['name', 'keys', 'pitch-file', 'image', 'link']);
        if (rest.length !== 0 || !flags.name || !flags.keys || !flags['pitch-file']) throw new UsageError('pitch takes --name, --keys <file> and --pitch-file <file>');
        const sshKeys = io
          .readFile(flags.keys)
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith('#'));
        const p: Pitch = { name: flags.name, pitch: io.readFile(flags['pitch-file']).trim(), sshKeys };
        if (flags.image !== undefined) p.image = flags.image as Pitch['image'];
        if (flags.link !== undefined) p.link = flags.link;
        return ok(await io.actions().pitch(p));
      }
      case 'grant': {
        const { rest, flags } = parse(args, ['id', 'token-file']);
        if (rest.length !== 0 || !flags.id || !flags['token-file']) throw new UsageError('grant takes --id <grantId> and --token-file <file>');
        return ok(await io.actions().grantStatus(flags.id, io.readFile(flags['token-file']).trim()));
      }
      default:
        throw new UsageError(cmd === undefined ? 'no command' : `unknown command ${cmd}`);
    }
  } catch (e) {
    const message = String((e as Error)?.message ?? e);
    return { code: e instanceof UsageError ? 2 : 1, out: JSON.stringify({ error: e instanceof UsageError ? `${message}. Run charter-mcp --help.` : message }, null, 2) };
  }
}
