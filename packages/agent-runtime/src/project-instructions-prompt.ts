import type { ProjectInstructions } from "./project-instructions.js";

export function projectInstructionsPrompt(
  instructions?: ProjectInstructions,
  projectPath?: string,
): string | undefined {
  const projectRoot = projectPath?.trim();
  const sections: string[] = [];
  if (projectRoot) {
    sections.push([
      "# Project",
      "",
      `This session belongs to the project rooted at the absolute path \`${projectRoot}\`. Resolve project-relative paths in the task and in the instructions below against it.`,
    ].join("\n"));
  }
  if (instructions?.entries.length) {
    sections.push([
      "# Project instructions",
      "",
      "The following instructions are loaded by Pi Workspace. Follow them when they apply to the task; entries later in this section are closer to the file being worked on and take precedence.",
      "",
      ...instructions.entries.flatMap((entry) => [
        `## ${entry.source}`,
        "",
        entry.content,
        "",
      ]),
    ].join("\n").trimEnd());
  }
  return sections.length ? sections.join("\n\n") : undefined;
}
