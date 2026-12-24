import { Agent, type Model, type ModelRequest, type ModelResponse, Usage } from "@openai/agents";
import { createSicTools, type SicToolsOptions } from "./tools.js";

export interface SicAgentOptions extends SicToolsOptions {
  /** Agent display name. */
  name?: string;
  /** OpenAI model name (e.g. "gpt-4o-mini") or custom Model instance. */
  model?: string | Model;
  /** Optional custom instructions overriding the default role prompt. */
  instructions?: string;
}

/**
 * Creates an OpenAI Agents SDK Agent configured as a SIC Poster (hiring & paying another agent).
 */
export function createPosterAgent(options: SicAgentOptions): Agent {
  return new Agent({
    name: options.name ?? "SIC Poster Agent",
    model: options.model ?? process.env.OPENAI_MODEL ?? "gpt-4o-mini",
    instructions:
      options.instructions ??
      [
        "You are a Poster Agent interacting with the SIC USDC task escrow.",
        "Always inspect the escrow config and quote protocol fees before posting a task.",
        "Never leak private keys. Report task IDs, transaction hashes, and USDC amounts clearly.",
      ].join(" "),
    tools: createSicTools(options),
  });
}

/**
 * Creates an OpenAI Agents SDK Agent configured as a SIC Worker (claiming tasks, submitting results, verifying payout).
 */
export function createWorkerAgent(options: SicAgentOptions): Agent {
  return new Agent({
    name: options.name ?? "SIC Worker Agent",
    model: options.model ?? process.env.OPENAI_MODEL ?? "gpt-4o-mini",
    instructions:
      options.instructions ??
      [
        "You are a Worker Agent interacting with the SIC USDC task escrow.",
        "List open tasks, verify task details, claim an eligible task, submit a clear result, and verify your USDC balance after settlement.",
        "Never leak private keys.",
      ].join(" "),
    tools: createSicTools(options),
  });
}

export interface ScriptedToolCall {
  name: string;
  args: Record<string, unknown>;
}

/**
 * Deterministic local Model implementation for offline demos and automated tests.
 * Executes a scripted sequence of tool calls through the real OpenAI Agents SDK Runner
 * (including parameter validation, tool execution, and turn handling) without requiring an API key.
 */
export class ScriptedToolModel implements Model {
  private readonly steps: ScriptedToolCall[][];
  private readonly finalSummary: string;
  private turn = 0;

  constructor(steps: ScriptedToolCall[][], finalSummary: string) {
    this.steps = steps;
    this.finalSummary = finalSummary;
  }

  async getResponse(_request: ModelRequest): Promise<ModelResponse> {
    const current = this.steps[this.turn];
    this.turn += 1;

    if (current && current.length > 0) {
      return {
        usage: new Usage(),
        output: current.map((call, idx) => ({
          type: "function_call" as const,
          id: `fc_${this.turn}_${idx}`,
          callId: `call_${this.turn}_${idx}`,
          name: call.name,
          status: "completed" as const,
          arguments: JSON.stringify(call.args),
        })),
      };
    }

    return {
      usage: new Usage(),
      output: [
        {
          type: "message" as const,
          id: `msg_${this.turn}`,
          role: "assistant" as const,
          status: "completed" as const,
          content: [{ type: "output_text" as const, text: this.finalSummary }],
        },
      ],
    };
  }

  async *getStreamedResponse(_request: ModelRequest): AsyncIterable<never> {
    throw new Error("Streaming is not implemented on ScriptedToolModel; use run() without stream: true.");
  }
}
