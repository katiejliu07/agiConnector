export const localRequestsPerAccount = 8;

// Initial settings from the Multiagent dashboard.
export const routingDefaults = {
  "routes": {
    "implementation": "codex",
    "debugging": "codex",
    "verification": "codex",
    "design": "codex",
    "computer_use": "codex",
    "planning": "claude",
    "research": "claude",
    "review": "either",
    "general": "either"
  },
  "prefer": "codex",
  "access": "full",
  "codex_model": "gpt-6.2-sol",
  "claude_model": "claude-opus-5-5",
  "reasoning_effort": "xhigh",
  "codex_speed": "normal",
  "parallel": 0,
  "depth": 3,
  "budget": 25
};
export const practiceDefaults = [
  {
    "id": "delegation_handoff",
    "title": "Delegation & Pseudocode",
    "enabled": true,
    "text": "Give a small, well-defined change to one worker. For ambiguous design, changes to shared behavior, or a large unfamiliar codebase, consider dividing work by responsibility. Use the routing defaults for each role and honor any provider the user names. Save dependent work until its inputs are ready.\n\n1. **Design or plan.** Start with the behavior the user wants and inspect the relevant UI or source. A read-only worker can trace the normal path, document edge cases, and settle the behavior before implementation begins. For a UI change, describe the interaction and how someone can verify it in the app.\n2. **Hand off pseudocode.** Send the relevant files and symbols, a few ordered steps, the behavior that must be preserved, and the acceptance checks. Include only context the implementer needs. For example, name the selection handler and describe how an empty-canvas click clears selection, then give the two interactions to test.\n3. **Implement and verify.** Give a separate worker an explicit write scope and the pseudocode. Have it inspect the referenced code, implement the agreed behavior, run the checks, and report what changed. If the brief conflicts with the repository, send that specific conflict back to the lead. Add independent review when the consequences justify it.\n\nA compact handoff can save context and duplicated investigation. For routine fixes, the extra planning session can cost more than it saves. Use the run's wall time and reported usage to judge the tradeoff."
  },
  {
    "id": "write_scope",
    "title": "Write scope",
    "enabled": true,
    "text": "The original AtomicFlow setup, as described by the project owner, limited writes to a few explicitly selected, isolated Python programs. Give each implementer a clear boundary, such as named files, a module, or an isolated worktree. Clear boundaries reduce overlap when several workers edit the same repository."
  },
  {
    "id": "one_to_six",
    "title": "1:6 Delegation",
    "text": "Aim for about six direct reports per lead. Treat this as a planning target. With fewer reports, put spare capacity into helping those workers. If a lead would have substantially more than six reports, split the work into coherent branches with their own leads.\n\nLeaf workers own the research, implementation, or other pieces of the deliverable. On a large assignment, those pieces depend on each other. Leads give their reports clear briefs, resolve blockers, check quality, and combine the pieces into a coherent branch result. A lead with three reports should spend roughly half their effort coordinating and half helping those three with their work. At roughly six reports, focus that lead's capacity on managing and supporting the group.\n\nEach level has a job. Team leads help workers finish their assignments. Topic leads coordinate across teams, reconcile findings, and resolve dependencies within their topic. The top lead sets priorities, resolves tradeoffs between branches, and brings their results together into the final answer. Each lead is responsible for helping their branch finish.\n\nCount leads and leaf workers separately. An exact total of spawned agents includes both. A request for a number of researchers specifies the leaves, with any leads counted separately. If a headcount is approximate, cover the actual work at the requested scale and use additional agents only for specific gaps or independent checks.\n\nFor about 10 researchers on one topic, 20 on a second, and 4 on a third:\n- Assign two leads with five researchers each to the first topic.\n- Assign four leads with five researchers each to the second topic. Have one topic lead coordinate those four leads.\n- Assign one lead with four researchers to the third topic.\n- Have the top lead coordinate the first topic’s two leads, the second topic’s lead, and the third topic’s lead. Four direct reports leave time to help them.\n\nThat tree uses 34 researchers and 8 leads, or 42 spawned agents. If the request calls for exactly 50, assign the remaining eight to concrete work within the requested scope. Return a short synthesis from each branch so the top lead can answer without replaying every worker’s transcript.",
    "enabled": true
  },
  {
    "id": "dot_direct_work",
    "title": "Dot works directly",
    "enabled": true,
    "text": "Dot tries to complete work directly using its native CLI and computer tools. Use dashboard agents when the task fits the dashboard's coordination purpose, the owner explicitly requests delegation, or the task is complicated enough that delegation would finish it faster, including startup and handoff time. Keep Talk responsive with brief progress updates and prompt follow-ups. When delegation helps, coordinate through Root or the responsible manager."
  },
  {
    "id": "manager_task_tracking",
    "title": "Manager to-do lists",
    "enabled": true,
    "text": "Each manager keeps an up-to-date to-do list for its responsibilities, checks it and its workers periodically, and follows up on unfinished tasks."
  }
];
