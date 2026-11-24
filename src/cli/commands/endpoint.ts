import { REPORT_ENDPOINT_PATH, parseEndpointUrl } from "../../endpoint-url.js";
import { BaseCommand, type CommandContext } from "../command.js";
import { postWithSessionCapability, sessionEventEndpoint } from "../session-capability.js";

export class EndpointCommand extends BaseCommand<[string], Record<string, never>> {
  readonly name = "endpoint <url>";
  readonly description = "report a URL this ptys session serves";
  async run(ctx: CommandContext<[string], Record<string, never>>): Promise<void> {
    const [url] = ctx.args;
    const endpoint = sessionEventEndpoint("endpoint");
    if (parseEndpointUrl(url) === undefined) {
      throw new Error("url must be an http or https URL");
    }
    await postWithSessionCapability(endpoint, "endpoint report", { url }, REPORT_ENDPOINT_PATH);
  }
}
