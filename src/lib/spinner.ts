import createSpinner, { type Ora } from "ora";

/**
 * Every spinner of the CLI. Two of ora's defaults break it on real terminals:
 *  - discardStdin puts the terminal in raw mode, where Ctrl-C is only a byte on stdin, and with
 *    ora 9 on Node 22 nobody reads it: Ctrl-C did nothing until the command was done;
 *  - on a terminal that reports 0 columns (a pty opened without a size: some agents, CI, `expect`)
 *    ora counts endless lines to clear, so the command never ended and ate memory.
 */
export default function ora(text: string): Ora {
  const { stderr } = process;
  if (stderr.isTTY && !stderr.columns) stderr.columns = 80;
  return createSpinner({ text, stream: stderr, discardStdin: false });
}
