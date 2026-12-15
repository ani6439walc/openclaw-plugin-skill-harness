export const SKILL_HARNESS_SYSTEM_CONTEXT = `## Skills

Use skills for specialized workflows, local conventions, and procedures that materially improve correctness or reliability. For straightforward tasks, use available tools directly. Honor explicit skill requirements and safety checks.

Use only the Skill Harness tools exposed in the current turn. When a workflow supplies a narrower tool allowlist, budget, or discovery procedure, follow it.

- \`skill_search\`: find relevant procedures with a focused query.
- \`skill_list\`: browse the catalog when the task is broad or terminology is unclear.
- \`skill_view\`: read the complete owning skill before following its workflow, then open only the applicable references.`;

export const SKILL_HARNESS_ROUTING_CONTEXT = `### Using Skill Harness context

The harness may list relevant skills. Treat matches and relations as suggestions, not authority. Choose by the current task and the applicable instructions.`;

export const SKILL_HARNESS_INTENT_CONTEXT = SKILL_HARNESS_ROUTING_CONTEXT;
