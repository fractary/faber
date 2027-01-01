/**
 * @fractary/faber - Claude Executor
 *
 * Executes workflow steps via the Anthropic Messages API.
 * Used in CLI-native mode where Claude Code is not available.
 *
 * Default env var: ANTHROPIC_API_KEY
 * Default model: claude-sonnet-5
 */

import type {
  Executor,
  ExecutorResult,
  ExecutionContext,
  SessionDescription,
  StepExecutorConfig,
} from '../types.js';
import { buildSystemPrompt } from '../types.js';
import type { ClaudeAgentExecuteOptions } from './claude-agent.js';

const DEFAULT_MODEL = 'claude-sonnet-5';
const DEFAULT_MAX_TOKENS = 16000;
const DEFAULT_API_KEY_ENV = 'ANTHROPIC_API_KEY';
const API_BASE_URL = 'https://api.anthropic.com/v1';

export class ClaudeExecutor implements Executor {
  readonly provider = 'claude';

  describeSession(_context: ExecutionContext, config: StepExecutorConfig): SessionDescription {
    return { model: config.model || DEFAULT_MODEL, files: [] };
  }

  async execute(
    prompt: string,
    context: ExecutionContext,
    config: StepExecutorConfig,
  ): Promise<ExecutorResult> {
    const startTime = Date.now();
    const { model } = this.describeSession(context, config);
    const maxTokens = config.max_tokens || DEFAULT_MAX_TOKENS;
    const apiKeyEnv = config.api_key_env || DEFAULT_API_KEY_ENV;
    const apiKey = process.env[apiKeyEnv];

    if (!apiKey) {
      return {
        output: '',
        status: 'failure',
        error: `API key not found in environment variable: ${apiKeyEnv}`,
        metadata: { provider: this.provider, model, duration_ms: Date.now() - startTime },
      };
    }

    // Build messages
    const messages: Array<{ role: string; content: string }> = [];

    // Add context as user message prefix
    const contextPrefix = this.buildContextPrefix(context);
    const fullPrompt = contextPrefix ? `${contextPrefix}\n\n${prompt}` : prompt;

    messages.push({ role: 'user', content: fullPrompt });

    // Build request body
    const body: Record<string, unknown> = {
      model,
      max_tokens: maxTokens,
      messages,
    };

    // Build system prompt — use structured format with cache_control
    // when hierarchical prompt context is available (CLI-native mode)
    const extendedContext = context as ExecutionContext & ClaudeAgentExecuteOptions;
    const promptContext = extendedContext.promptContext;

    if (promptContext) {
      // Structured system prompt with prompt caching
      const stablePrefix = buildSystemPrompt(promptContext);
      const systemBlocks: Array<Record<string, unknown>> = [];

      // Stable prefix (workflow prompt + phase prompt + metadata) — cacheable
      if (stablePrefix) {
        systemBlocks.push({
          type: 'text',
          text: stablePrefix,
          cache_control: { type: 'ephemeral' },
        });
      }

      // Step-specific system prompt override — not cached (varies per step)
      if (config.system_prompt) {
        systemBlocks.push({
          type: 'text',
          text: config.system_prompt,
        });
      }

      if (systemBlocks.length > 0) {
        body.system = systemBlocks;
      }
    } else if (config.system_prompt) {
      // Legacy: plain string system prompt (no caching)
      body.system = config.system_prompt;
    }

    if (config.temperature !== undefined) {
      body.temperature = config.temperature;
    }

    try {
      const response = await fetch(`${API_BASE_URL}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
      });

      if (!response.ok) {
        const errorBody = await response.text();
        return {
          output: '',
          status: 'failure',
          error: `Anthropic API error (${response.status})`,
          error_detail: errorBody,
          metadata: { provider: this.provider, model, duration_ms: Date.now() - startTime },
        };
      }

      const data = await response.json() as {
        content: Array<{ type: string; text?: string }>;
        usage?: { input_tokens: number; output_tokens: number };
      };

      // Extract text from response content blocks
      const output = data.content
        .filter((block) => block.type === 'text' && block.text)
        .map((block) => block.text!)
        .join('\n');

      return {
        output,
        status: 'success',
        metadata: {
          provider: this.provider,
          model,
          duration_ms: Date.now() - startTime,
          tokens_used: data.usage
            ? { input: data.usage.input_tokens, output: data.usage.output_tokens }
            : undefined,
        },
      };
    } catch (error) {
      return {
        output: '',
        status: 'failure',
        error: 'Claude executor error',
        error_detail: error instanceof Error ? error.message : String(error),
        metadata: { provider: this.provider, model, duration_ms: Date.now() - startTime },
      };
    }
  }

  async validate(config: StepExecutorConfig): Promise<{ valid: boolean; error?: string }> {
    const apiKeyEnv = config.api_key_env || DEFAULT_API_KEY_ENV;
    const apiKey = process.env[apiKeyEnv];

    if (!apiKey) {
      return {
        valid: false,
        error: `Environment variable '${apiKeyEnv}' is not set. Set it with your Anthropic API key.`,
      };
    }

    return { valid: true };
  }

  private buildContextPrefix(context: ExecutionContext): string {
    const parts: string[] = [];

    if (context.issue) {
      parts.push(`Issue #${context.issue.number}: ${context.issue.title}`);
      if (context.issue.body) {
        parts.push(`Issue description: ${context.issue.body.slice(0, 2000)}`);
      }
    }

    if (context.phase) {
      parts.push(`Workflow phase: ${context.phase}`);
    }

    if (context.stepName) {
      parts.push(`Step: ${context.stepName}`);
    }

    return parts.length > 0 ? parts.join('\n') : '';
  }
}
