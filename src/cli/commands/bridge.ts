import { Option, type Command } from "commander";
import { CONTROL_SOCKET_SUPPORTED } from "../../server/control-socket.js";
import { DRAIN_TIMEOUT_MS, exitAfterFlush, runBridge, type BridgeOutcome } from "../bridge.js";
import { INSTANCE_OPTION } from "../client-command.js";
import { BaseCommand, type CommandContext, type OptionSpec } from "../command.js";
import { describeMissingServer, describeRejectedSockets, findControlSocket, resolveInstance } from "../target.js";

export const BRIDGE_EXIT = {
  closed: 0,
  failed: 1,
  usage: 2,
  noServer: 3,
  unreachable: 4,
} as const;

const DRAIN_TIMEOUT_SECONDS = DRAIN_TIMEOUT_MS / 1000;

const SERVER_GONE_CODES: ReadonlySet<string> = new Set(["ECONNREFUSED", "ENOENT"]);

const EXIT_CODES_HELP = `
Not an interactive command: a transport for clients such as choux, which speak HTTP and WebSocket
through its stdin and stdout. Only protocol bytes reach stdout; diagnostics go to stderr.

Exit codes:
  ${BRIDGE_EXIT.closed}  the connection closed normally
  ${BRIDGE_EXIT.failed}  stdin, stdout or the connection failed, the socket could not be opened for another reason (such as EACCES), or shutdown did not finish within ${DRAIN_TIMEOUT_SECONDS} s of stdin closing or the connection ending
  ${BRIDGE_EXIT.usage}  invalid usage: --server, PTYS_SERVER without --instance, unexpected arguments, an invalid instance name, or a platform without a control socket
  ${BRIDGE_EXIT.noServer}  no usable control socket for the instance: none exists, or only untrusted ones
  ${BRIDGE_EXIT.unreachable}  the control socket refused the connection or is gone: its server is not running`;

const STREAM_LABELS = {
  stdin: "stdin",
  stdout: "stdout",
  socket: "the control socket connection",
} as const;

export interface BridgeCommandOptions {
  instance?: string;
  server?: string;
}

interface BridgeTarget {
  instance: string;
  socketPath: string;
}

class BridgeRefusal extends Error {
  readonly exitCode: number;

  constructor(exitCode: number, message: string) {
    super(message);
    this.exitCode = exitCode;
  }
}

function selectTarget(options: BridgeCommandOptions): BridgeTarget {
  if (options.server !== undefined) {
    throw new BridgeRefusal(BRIDGE_EXIT.usage, "ptys bridge: --server is not accepted; a bridge reaches only a local control socket, named by --instance");
  }
  const environmentServer = process.env.PTYS_SERVER;
  if (options.instance === undefined && environmentServer !== undefined && environmentServer.length > 0) {
    throw new BridgeRefusal(BRIDGE_EXIT.usage, "ptys bridge: PTYS_SERVER is set, but a bridge reaches only a local control socket; pass --instance");
  }
  if (!CONTROL_SOCKET_SUPPORTED) {
    throw new BridgeRefusal(BRIDGE_EXIT.usage, `ptys bridge: there is no control socket to bridge on ${process.platform}`);
  }

  let instance: string;
  try {
    instance = resolveInstance(options.instance);
  } catch (error) {
    throw new BridgeRefusal(BRIDGE_EXIT.usage, `ptys bridge: ${error instanceof Error ? error.message : String(error)}`);
  }
  const lookup = findControlSocket(instance);
  if (!lookup.found) {
    const ignored = lookup.rejected.length === 0 ? "" : `; ignored ${describeRejectedSockets(lookup.rejected)}`;
    throw new BridgeRefusal(BRIDGE_EXIT.noServer, `ptys bridge: ${describeMissingServer(instance)}${ignored}`);
  }
  return { instance, socketPath: lookup.socketPath };
}

function describeOutcome(outcome: BridgeOutcome, target: BridgeTarget): { exitCode: number; message?: string } {
  switch (outcome.kind) {
    case "closed":
      return { exitCode: BRIDGE_EXIT.closed };
    case "unreachable":
      return SERVER_GONE_CODES.has(outcome.error.code ?? "")
        ? {
          exitCode: BRIDGE_EXIT.unreachable,
          message: `ptys bridge: ${outcome.error.message}; no ptys server is running for instance ${target.instance}`,
        }
        : { exitCode: BRIDGE_EXIT.failed, message: `ptys bridge: cannot connect: ${outcome.error.message}` };
    case "broken":
      return { exitCode: BRIDGE_EXIT.failed, message: `ptys bridge: ${STREAM_LABELS[outcome.stream]} failed: ${outcome.error.message}` };
    case "drain-timeout":
      return {
        exitCode: BRIDGE_EXIT.failed,
        message: `ptys bridge: shutdown did not finish within ${DRAIN_TIMEOUT_SECONDS} s; output not yet read was dropped`,
      };
  }
}

function exitWith(exitCode: number, message?: string): void {
  if (message !== undefined) console.error(message);
  process.exitCode = exitCode;
}

export class BridgeCommand extends BaseCommand<[], BridgeCommandOptions> {
  readonly name = "bridge";
  readonly description = "pipe stdin and stdout to a local server's control socket, byte for byte";
  get options(): OptionSpec[] { return [INSTANCE_OPTION]; }

  register(program: Command): Command {
    return super.register(program)
      .addOption(new Option("--server <addr>").hideHelp())
      .allowExcessArguments(false)
      .addHelpText("after", EXIT_CODES_HELP)
      .exitOverride((error) => process.exit(error.exitCode === 0 ? 0 : BRIDGE_EXIT.usage));
  }

  async run(ctx: CommandContext<[], BridgeCommandOptions>): Promise<void> {
    process.stderr.on("error", () => {});
    let target: BridgeTarget;
    try {
      target = selectTarget(ctx.options);
    } catch (error) {
      if (!(error instanceof BridgeRefusal)) throw error;
      exitWith(error.exitCode, error.message);
      return;
    }
    const outcome = await runBridge(target.socketPath, { stdin: process.stdin, stdout: process.stdout });
    const { exitCode, message } = describeOutcome(outcome, target);
    exitWith(exitCode, message);
    if (outcome.kind === "drain-timeout") {
      exitAfterFlush(process.stderr, () => process.exit());
    }
  }
}
