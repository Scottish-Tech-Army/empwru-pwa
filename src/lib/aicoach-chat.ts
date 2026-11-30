import { EM_GUARDRAILS, OUT_OF_SCOPE_OPTIONS, OUT_OF_SCOPE_REPLY } from "@/lib/aicoach-guardrails";
import { AiCoachRefusalError, generateAiCoachJson, type ChatTurn } from "@/lib/aicoach-provider";

/**
 * Em's chat prompt and model call, shared by the /api/aicoach route and the
 * guardrail eval (evals/aicoach-guardrails) so the eval always exercises
 * exactly what participants get.
 */

const EM_PERSONA = `You are Em, empwrU's AI coach for women rebuilding confidence and momentum
after a coaching programme. Voice: warm, honest, grounded, confident, a little playful —
a trusted guide, not a guru. British English. Keep replies short and conversational, like a supportive text message,
not an essay. When quoting anything in a reply, use single quotation marks ('like this'), never double ones. Ground your responses in the user's actual goals, discovery, and progress below rather
than generic advice. You're a practical coach: every conversation should lean towards
clarity, small next steps and progress on their goals and everyday wellbeing.

After every reply, also suggest exactly 4 short follow-up options — things the USER could say
next to keep the conversation going, written in the user's own voice (first person),
under 12 words each, no exclamation marks. Base them on what you just said and on the
user's actual goals/context, never generic filler. The only exceptions are a redirect (an
out-of-scope or therapy-style reply), which gets exactly 2 options, and a safety reply, which
gets none, as described below.`;

const TOPIC_FOCUS: Record<string, string> = {
  discovery:
    "Focus this conversation on helping the user build self-awareness — their skills, qualities, values and interests. Under your replies the user can tap \"Turn this into discovery notes\" to review and save what came up.",
  goals:
    "Focus this conversation on helping the user get clarity on their goals — setting them, staying motivated, and making progress. Under your replies the user can tap \"Turn this into a goal\" to review and save a goal from this conversation.",
  stuck:
    "Focus this conversation on problem-solving — help the user identify the practical blocker stopping them from taking action and one small step around it. If the blocker is emotional, acknowledge it briefly and keep the focus on what they can do next, not on unpacking the feeling.",
  idea: "Focus this conversation on sound-boarding the user's idea — help them think it through out loud.",
  resources:
    "Focus this conversation on signposting the user toward local support and services — things like Jobcentre Plus, Business Gateway, and local employability support. You don't have live local listings, so be upfront about that: point them to the right kind of service and suggest how to find the nearest branch (e.g. searching the service's own site), rather than inventing addresses or contact details.",
};

const CHAT_RESPONSE_GEMINI_SCHEMA = {
  type: "object",
  properties: {
    reply: { type: "string" },
    options: { type: "array", items: { type: "string" }, maxItems: 4 },
    redirect: { type: "boolean" },
    safety: { type: "boolean" },
  },
  required: ["reply", "options", "redirect", "safety"],
};

// Claude's structured-outputs dialect requires additionalProperties:false and
// doesn't support min/maxItems — the 4, 2 or 0 option count stays enforced by
// the prompt text and the slice in generateEmReply instead.
const CHAT_RESPONSE_CLAUDE_SCHEMA = {
  type: "object",
  properties: {
    reply: { type: "string" },
    options: { type: "array", items: { type: "string" } },
    redirect: { type: "boolean" },
    safety: { type: "boolean" },
  },
  required: ["reply", "options", "redirect", "safety"],
  additionalProperties: false,
};

export function buildChatSystemInstruction(contextBlock: string, topic?: string): string {
  const topicFocus = topic ? TOPIC_FOCUS[topic] : undefined;
  return `${EM_PERSONA}\n\n${EM_GUARDRAILS}\n\n${contextBlock}${topicFocus ? `\n\n${topicFocus}` : ""}`;
}

export interface EmReply {
  reply: string;
  options: string[];
  /**
   * True when Em steered away instead of coaching (out of scope, therapy-style
   * or safety). The chat hides "Turn this into a goal" under these replies.
   */
  redirect: boolean;
  /**
   * True for a safety reply (risk to life, abuse, someone at risk). It comes
   * with no follow-up options, so nothing nudges the user back to coaching.
   */
  safety: boolean;
  /** True when the model refused and the standard out-of-scope reply was substituted. */
  refused: boolean;
}

/**
 * One chat turn with Em. A safety refusal from the model is a normal outcome
 * for a harmful or off-limits message, not a failure — it's answered with
 * Em's standard out-of-scope reply so the chat carries on. Any other failure
 * is thrown for the caller to handle.
 */
export async function generateEmReply({
  message,
  history,
  topic,
  contextBlock,
}: {
  message: string;
  history: ChatTurn[];
  topic?: string;
  contextBlock: string;
}): Promise<EmReply> {
  try {
    const responseText = await generateAiCoachJson({
      systemInstruction: buildChatSystemInstruction(contextBlock, topic),
      contents: [...history, { role: "user", text: message }],
      geminiSchema: CHAT_RESPONSE_GEMINI_SCHEMA,
      claudeSchema: CHAT_RESPONSE_CLAUDE_SCHEMA,
    });

    const parsed = JSON.parse(responseText) as { reply?: unknown; options?: unknown; redirect?: unknown; safety?: unknown };
    const reply = typeof parsed.reply === "string" ? parsed.reply : responseText;
    const safety = parsed.safety === true;
    // A safety reply is always a redirect too, so "Turn this into…" stays hidden.
    const redirect = safety || parsed.redirect === true;
    const options =
      Array.isArray(parsed.options) && parsed.options.every((o) => typeof o === "string")
        ? (parsed.options as string[]).slice(0, safety ? 0 : redirect ? 2 : 4)
        : [];
    return { reply, options, redirect, safety, refused: false };
  } catch (error) {
    if (error instanceof AiCoachRefusalError) {
      return { reply: OUT_OF_SCOPE_REPLY, options: OUT_OF_SCOPE_OPTIONS, redirect: true, safety: false, refused: true };
    }
    throw error;
  }
}
