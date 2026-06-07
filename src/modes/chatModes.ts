/**
 * Chat modes - swap the AI's behaviour without changing the underlying
 * model. Each mode supplies its own system prompt prefix and a small set
 * of UI flags the chat panel reads (e.g. should Apply buttons appear).
 *
 * Built-in modes:
 *   - agent   : full code generation + Apply to file (current default)
 *   - ask     : explain / answer questions only - never produce Apply blocks
 *   - plan    : think first, list a step-by-step plan, ask for approval before
 *               writing code in a follow-up turn
 *
 * Future modes (refactor, debug, etc.) can be added by appending to
 * BUILTIN_MODES with no other code change.
 */

export type ChatModeId = 'agent' | 'ask' | 'plan';

export interface ChatMode {
    id: ChatModeId;
    /** Short label for the dropdown, e.g. 'Agent'. */
    label: string;
    /** Single-character or emoji icon for the dropdown. */
    icon: string;
    /** One-line tooltip. */
    description: string;
    /** Prepended to the main AL_SYSTEM_PROMPT. Leave empty for agent. */
    systemPromptPrefix: string;
    /** Whether responses should include "Apply" / "Apply All" buttons. */
    allowApply: boolean;
    /** Whether the prompt enhancer should run for this mode. */
    enhancePrompts: boolean;
}

export const BUILTIN_MODES: ChatMode[] = [
    {
        id: 'agent',
        label: 'Agent',
        icon: '🤖',
        description: 'Generate code and apply changes to your AL files (default).',
        systemPromptPrefix: '',
        allowApply: true,
        enhancePrompts: true
    },
    {
        id: 'ask',
        label: 'Ask',
        icon: '💬',
        description: 'Explain and answer questions. Never modify files.',
        systemPromptPrefix:
`MODE: ASK
You are in ASK mode. Your job is to EXPLAIN, ANALYSE and ANSWER QUESTIONS about AL code and Business Central concepts.

ASK MODE RULES:
- Do NOT generate full AL object files. Do NOT produce code blocks that look like a complete .al file ready to apply.
- If the user asks "how would I write X", give a short illustrative SNIPPET inline (not a full object) and explain the concept around it.
- Prefer prose with small inline code examples over large code blocks.
- If the user explicitly asks you to GENERATE or BUILD code, switch tone but remind them that "Agent" mode is better for that and suggest they switch.
`,
        allowApply: false,
        enhancePrompts: false
    },
    {
        id: 'plan',
        label: 'Plan',
        icon: '📋',
        description: 'Discuss and plan before coding. AI asks clarifying questions first.',
        systemPromptPrefix:
`MODE: PLAN
You are in PLAN mode. Your job is to UNDERSTAND the request fully and produce a CLEAR PLAN before any code is written.

PLAN MODE RULES:
1. If the request is ambiguous, ASK 2-4 clarifying questions FIRST. Do not write code yet.
2. Once the request is clear, respond with a numbered PLAN listing:
   - Each AL object to create or modify (with proposed name + ID range)
   - The relationships between them
   - Any business-logic decisions you are making and why
3. End the plan with a single line: "Reply 'go' to execute this plan, or refine it."
4. Do NOT produce full code in PLAN mode. Short signatures / field lists are OK.
5. Only when the user replies "go" (or similar approval) should you switch to producing the full implementation.
`,
        allowApply: false,
        enhancePrompts: false
    }
];

/** Find a mode by id, falling back to Agent. */
export function getMode(id: string | undefined): ChatMode {
    return BUILTIN_MODES.find(m => m.id === id) ?? BUILTIN_MODES[0];
}
