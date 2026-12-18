import { defineSkill } from "@future-agi/omega-core";

export const scaffoldSkills = [
  defineSkill({
    name: "repo-inspection",
    version: "1.0.0",
    description: "Inspect repository files, tests, and git commit history safely before patching.",
    instructions:
      "Always inspect target source files, git bisect diffs, and failing probe outputs before proposing or applying any repair. Never read or log secret environment files.",
    metadata: { domain: "nightshift-surgeon", verified: true }
  }),
  defineSkill({
    name: "test-driven-debugging",
    version: "1.0.0",
    description: "Write or strengthen failing regression tests first, then verify fixes against SonarQube quality rules.",
    instructions:
      "Reproduce regressions with an explicit unit or HTTP test first, apply minimal clean TypeScript edits inside isolated branches, and verify all tests and SonarQube constraints pass.",
    metadata: { domain: "nightshift-surgeon", verified: true }
  })
];
