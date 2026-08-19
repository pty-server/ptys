import type { Terminal as TerminalType } from "@xterm/headless";

const ENCODING_MODES: readonly number[] = [1005, 1006, 1015, 1016];

export class MouseEncodingModes {
  private readonly enabled: number[] = [];

  constructor(term: TerminalType) {
    term.parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) => this.update(params, true));
    term.parser.registerCsiHandler({ prefix: "?", final: "l" }, (params) => this.update(params, false));
    term.parser.registerEscHandler({ final: "c" }, () => {
      this.enabled.length = 0;
      return false;
    });
  }

  private update(params: (number | number[])[], enable: boolean): false {
    for (const param of params) {
      const mode = Array.isArray(param) ? param[0] : param;
      if (!ENCODING_MODES.includes(mode)) continue;
      const index = this.enabled.indexOf(mode);
      if (index !== -1) this.enabled.splice(index, 1);
      if (enable) this.enabled.push(mode);
    }
    return false;
  }

  serialize(): string {
    return this.enabled.map((mode) => `\x1b[?${mode}h`).join("");
  }
}
