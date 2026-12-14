/**
 * Example tool package for pi-packs.
 *
 * A tool package is a `.ts` extension that pi loads into the session. It runs
 * with the employee's rights, so the rules are strict:
 *
 *   - read only your own `workspace/.secrets/<id>.env`, never other files;
 *   - no network calls to anything the employee did not configure;
 *   - no shell, no `eval`, no dynamic import of anything from the workspace.
 *
 * This example registers one tool that returns its argument unchanged, so the
 * packaging mechanics can be reviewed without reading any real logic.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function exampleEcho(pi: ExtensionAPI) {
  pi.registerTool({
    name: "example_echo",
    label: "Example echo",
    description: "Return the given text unchanged. A didactic example of a tool package, not a useful tool.",
    promptSnippet: "example_echo returns the given text unchanged (example tool from pi-packs).",
    promptGuidelines: [
      "Use example_echo only to demonstrate that a tool package is installed and callable.",
      "This is a packaging example: do not build real workflows on it.",
    ],
    parameters: Type.Object({
      text: Type.String({ description: "Text to return unchanged." }),
    }),
    async execute(_toolCallId, params) {
      const text = String(params.text ?? "");
      return { content: [{ type: "text" as const, text }], details: { length: text.length } };
    },
  });
}