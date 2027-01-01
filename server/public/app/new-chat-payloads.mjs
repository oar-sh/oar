// What New Chat loads when it opens (journal-view.js): the model catalog and
// each provider's settings, keyed as provider readiness and the picker key
// them. A relay without a provider answers null for it: not offered, and not
// "could not load" either.

import {
  loadClaudeApiSettings,
  loadClaudeCloudSettings,
  loadClaudeSettings,
  loadCopilotSettings,
  loadCursorSettings,
  loadDeepSeekSettings,
  loadGeminiApiSettings,
  loadGeminiPlanSettings,
  loadGrokSettings,
  loadOpenAICodexSettings, loadCodexPlanSettings,
  loadModelCatalog,
  loadOpenAIApiSettings,
  loadOpenAISettings,
  loadQwenImageSettings,
} from './api-client.js';

export async function loadNewChatPayloads() {
  const [catalog, openai, claude, cursor, grok, claudeCloud, deepseek, claudeApi, copilot, openaiApi, geminiPlan, geminiApi, openaiCodex, codexPlan, qwen] = await Promise.all([
    loadModelCatalog(),
    loadOpenAISettings(),
    loadClaudeSettings(),
    loadCursorSettings(),
    loadGrokSettings(),
    loadClaudeCloudSettings(),
    loadDeepSeekSettings(),
    loadClaudeApiSettings(),
    // The Copilot switch: listed like the others while it is on.
    loadCopilotSettings(),
    loadOpenAIApiSettings().catch(() => null),
    // Gemini on the Google AI plan; listed while on and agy is verified.
    loadGeminiPlanSettings().catch(() => null),
    // The Gemini API (an API key, the bridge).
    loadGeminiApiSettings().catch(() => null),
    // OpenAI over Codex (its state and the bridge-chats flag).
    loadOpenAICodexSettings().catch(() => null),
    // Codex on the ChatGPT plan (signed in, switch, install).
    loadCodexPlanSettings().catch(() => null),
    // Qwen Image (its key, workspace and switch).
    loadQwenImageSettings().catch(() => null),
  ]);
  return { catalog, openai, claude, cursor, grok, claudeCloud, deepseek, claudeApi, copilot, openaiApi, geminiPlan, geminiApi, openaiCodex, codexPlan, qwen };
}
