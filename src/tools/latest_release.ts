import type { LlmTool } from "../llm.js";
import { checkLatestRelease } from "../releases.js";

export const definition: Extract<LlmTool, { type: "function" }> = {
  type: "function",
  name: "latest_release",
  description:
    "Find the latest release of software, a library or a protocol from its official GitHub release list: it compares versions and dates and reports the latest stable and latest major release, any newer prerelease, the changelog, and the project's SDK versions, numbered separately. Use it whenever Vishnu asks for the latest or current version or release of something, or whether a version is out: a web search often returns an article about an older release. Pass repo when you know the official repository; otherwise only project, then choose the official repository from the candidates it returns. Report versions and dates exactly as returned.",
  inputSchema: {
    type: "object",
    properties: {
      project: {
        type: "string",
        description: 'The software or protocol as Vishnu named it, e.g. "A2A protocol", "Kubernetes", "React".',
      },
      repo: {
        type: "string",
        description:
          'The project\'s official GitHub repository as owner/name or a github.com URL, e.g. "nodejs/node". For a protocol or product, give the repository of the specification or product itself, not of one of its SDKs. Leave it out if you are not sure.',
      },
    },
    required: ["project"],
  },
};

export async function handler(input: unknown): Promise<string> {
  const values = input as { project?: unknown; repo?: unknown };
  const project = typeof values.project === "string" ? values.project.trim() : "";
  if (!project) {
    throw new Error("project must be the name of the software or protocol.");
  }
  return checkLatestRelease({
    project,
    repo: typeof values.repo === "string" ? values.repo : undefined,
  });
}
