/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { GoogleGenAI } from './js-genai.js';
import { matchBackupToolCall, validateAgainstSchema } from './shared.js';

export function getFormattedDate() {
  const today = new Date();
  return today.toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

export function parseToolFunctionName(fnName) {
  // Format: _<frameId>_<toolName>
  const match = String(fnName || '').match(/^_(-?\d+)_(.+)$/s);
  if (!match) {
    return { frameId: 0, name: fnName };
  }
  return { frameId: parseInt(match[1], 10), name: match[2] };
}

export function buildPromptConfig(tools, { forceToolCall = false } = {}) {
  const systemInstruction = [
    'You are an assistant embedded in a browser tab.',
    'User prompts typically refer to the current tab unless stated otherwise.',
    'Use the provided tools to query page content or control the page when you need it.',
    `Today's date is: ${getFormattedDate()}`,
    'CRITICAL RULE: Whenever the user provides a relative date (e.g., "next Monday", "tomorrow", "in 3 days"), you must calculate the exact calendar date based on today\'s date.',
    'CRITICAL RULE: Do not try to use other tools than the available ones.',
  ];

  const functionDeclarations = (tools || []).map(
    ({
      frameId = 0,
      name,
      description,
      inputSchema: parametersJsonSchema,
      outputSchema: responseJsonSchema,
    }) => {
      const decl = {
        name: `_${frameId}_${name}`,
        description,
      };
      if (parametersJsonSchema) decl.parametersJsonSchema = parametersJsonSchema;
      if (responseJsonSchema) decl.responseJsonSchema = responseJsonSchema;
      return decl;
    },
  );

  const config = {
    systemInstruction,
    tools: [{ functionDeclarations }],
  };

  if (forceToolCall && functionDeclarations.length > 0) {
    config.toolConfig = {
      functionCallingConfig: {
        mode: 'ANY',
      },
    };
  }

  return config;
}

function isRetryableOrModelFailure(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  if (/api_key_invalid|api key not valid|invalid api key|permission_denied|\b401\b|\b403\b/.test(msg)) {
    return false;
  }
  return true;
}

/**
 * Executes a natural-language prompt using the 4B pipeline:
 * 1. Try primary Gemini model (forcing tool call if configured)
 * 2. Fall back across candidate models on failure/rate-limit/no-tool-call
 * 3. Fast WebMCP mode returns tool result directly after 1 AI turn (2x quota)
 * 4. If all models fail and backupMatcherEnabled is true, match basic phrases to WebMCP tools
 */
export async function runPromptPipeline({
  tabId,
  message,
  tools,
  settings,
  executeTool,
  refreshTools,
  onLog = () => {},
  onTrace = () => {},
  createGenAI = (apiKey) => new GoogleGenAI({ apiKey }),
  chatSession = null,
}) {
  const trimmed = String(message || '').trim();
  if (!trimmed) {
    return { ok: false, error: 'Prompt is empty.' };
  }

  let currentTools = tools || [];
  if (currentTools.length === 0) {
    const err = 'No WebMCP tools registered on the active page.';
    onLog(`⚠️ ${err}`);
    return { ok: false, error: err };
  }

  onLog(`User prompt: "${trimmed}"`);

  const fastMode = Boolean(settings?.fastWebMcpMode);
  const forceToolCall = Boolean(settings?.forceToolCall);
  const singleCommandMode = settings?.singleCommandMode !== false;
  const backupEnabled = settings?.backupMatcherEnabled !== false;

  const candidateModels = [...new Set([settings?.model, ...(settings?.fallbackModels || [])].filter(Boolean))];
  let lastError = '';

  if (settings?.apiKey && candidateModels.length > 0) {
    const genAI = createGenAI(settings.apiKey);

    for (let i = 0; i < candidateModels.length; i++) {
      const model = candidateModels[i];
      try {
        const turnResult = await executeWithModel({
          genAI,
          model,
          tabId,
          message: trimmed,
          tools: currentTools,
          fastMode,
          forceToolCall,
          singleCommandMode,
          chatSession: i === 0 && !singleCommandMode ? chatSession : null,
          executeTool,
          refreshTools,
          onLog,
          onTrace,
        });
        return turnResult;
      } catch (err) {
        lastError = err?.message || String(err);
        if (i < candidateModels.length - 1 && isRetryableOrModelFailure(err)) {
          onLog(`⚠️ Model "${model}" failed (${lastError}). Trying fallback model...`);
          continue;
        }
        onLog(`⚠️ Model "${model}" failed: ${lastError}`);
        if (!isRetryableOrModelFailure(err)) break;
      }
    }
  } else {
    lastError = 'Gemini API key is not set.';
  }

  // 4B Backup: local keyword-to-WebMCP matcher when all AI models fail or no API key
  if (backupEnabled) {
    const match = matchBackupToolCall(trimmed, currentTools);
    if (match) {
      onLog(`↪️ Using 4B backup (${match.reason}): calling WebMCP tool "${match.tool.name}"`);
      try {
        const result = await executeTool(
          tabId,
          match.tool.name,
          match.inputArgs,
          match.tool.frameId ?? 0,
        );
        const formatted = formatResult(result);
        onLog(`Tool "${match.tool.name}" result (via backup): ${formatted}`);
        return {
          ok: true,
          via: 'backup',
          model: null,
          toolCalls: [
            {
              name: match.tool.name,
              args: match.inputArgs,
              result: formatted,
            },
          ],
          resultText: formatted,
          notice: lastError ? `Executed via WebMCP backup (${lastError})` : 'Executed via WebMCP backup',
        };
      } catch (toolErr) {
        const errMsg = toolErr?.message || String(toolErr);
        onLog(`⚠️ Backup tool "${match.tool.name}" failed: ${errMsg}`);
        return { ok: false, via: 'backup', error: errMsg };
      }
    }
  }

  return {
    ok: false,
    error: lastError || 'No Gemini model succeeded and no backup command matched.',
  };
}

async function executeWithModel({
  genAI,
  model,
  tabId,
  message,
  tools,
  fastMode,
  forceToolCall,
  singleCommandMode,
  chatSession,
  executeTool,
  refreshTools,
  onLog,
  onTrace,
}) {
  let activeTools = tools;
  const chat = chatSession || genAI.chats.create({ model });
  const initialConfig = buildPromptConfig(activeTools, { forceToolCall });
  const sendParams = { message, config: initialConfig };
  onTrace({ userPrompt: sendParams, model });

  let currentResult = singleCommandMode
    ? await genAI.models.generateContent({
        model,
        contents: [{ role: 'user', parts: [{ text: message }] }],
        config: initialConfig,
      })
    : await chat.sendMessage(sendParams);

  const historyContents = singleCommandMode
    ? [{ role: 'user', parts: [{ text: message }] }]
    : null;

  const executedCalls = [];
  const maxTurns = 5;

  for (let turn = 0; turn < maxTurns; turn++) {
    onTrace({ response: currentResult, model });
    const functionCalls = currentResult?.functionCalls || [];

    if (functionCalls.length === 0) {
      if (turn === 0 && forceToolCall) {
        throw new Error(`Model "${model}" returned no tool call despite ANY mode`);
      }
      const text = currentResult?.text?.trim();
      if (!text) {
        onLog(`⚠️ AI response has no text: ${JSON.stringify(currentResult?.candidates || [])}`);
      } else {
        onLog(`AI result (${model}): ${text}`);
      }
      return {
        ok: true,
        via: 'gemini',
        model,
        chat: singleCommandMode ? null : chat,
        toolCalls: executedCalls,
        resultText: text || executedCalls.map((c) => `${c.name}: ${c.result}`).join('\n'),
      };
    }

    const toolResponses = [];
    for (const { name: fnName, args: inputArgs } of functionCalls) {
      const { frameId, name } = parseToolFunctionName(fnName);
      onLog(`AI (${model}) calling tool "${name}" with ${JSON.stringify(inputArgs || {})}`);
      try {
        const result = await executeTool(tabId, name, inputArgs || {}, frameId);
        const toolMeta = activeTools.find((t) => t.name === name && (t.frameId ?? 0) === frameId);
        if (toolMeta?.outputSchema) {
          let parsed = result;
          if (typeof result === 'string') {
            try {
              parsed = JSON.parse(result);
            } catch {}
          }
          const check = validateAgainstSchema(parsed, toolMeta.outputSchema);
          if (!check.valid) {
            onLog(`⚠️ Output schema mismatch for "${name}": ${check.errors.join('; ')}`);
          }
        }
        const formatted = formatResult(result);
        toolResponses.push({ functionResponse: { name: fnName, response: { result } } });
        executedCalls.push({ name, args: inputArgs || {}, result: formatted });
        onLog(`Tool "${name}" result: ${formatted}`);
      } catch (e) {
        const errMsg = e?.message || String(e);
        onLog(`⚠️ Error executing tool "${name}": ${errMsg}`);
        toolResponses.push({ functionResponse: { name: fnName, response: { error: errMsg } } });
        executedCalls.push({ name, args: inputArgs || {}, error: errMsg });
      }
    }

    // Fast WebMCP Mode: skip the 2nd LLM summary call to double free-tier quota & halve latency
    if (fastMode) {
      const summary = executedCalls
        .map((c) => (c.error ? `Error (${c.name}): ${c.error}` : `${c.name}: ${c.result}`))
        .join('\n');
      return {
        ok: true,
        via: 'gemini',
        model,
        chat: singleCommandMode ? null : chat,
        toolCalls: executedCalls,
        resultText: summary,
      };
    }

    if (refreshTools) {
      activeTools = (await refreshTools()) || activeTools;
    }

    const followUpConfig = buildPromptConfig(activeTools, { forceToolCall: false });
    if (singleCommandMode) {
      const modelContent = currentResult?.candidates?.[0]?.content;
      if (modelContent) historyContents.push(modelContent);
      historyContents.push({
        role: 'user',
        parts: toolResponses,
      });
      onTrace({ userPrompt: { message: toolResponses, config: followUpConfig }, model });
      currentResult = await genAI.models.generateContent({
        model,
        contents: historyContents,
        config: followUpConfig,
      });
    } else {
      const followUpParams = { message: toolResponses, config: followUpConfig };
      onTrace({ userPrompt: followUpParams, model });
      currentResult = await chat.sendMessage(followUpParams);
    }
  }

  return {
    ok: true,
    via: 'gemini',
    model,
    chat: singleCommandMode ? null : chat,
    toolCalls: executedCalls,
    resultText: executedCalls.map((c) => c.result || c.error).join('\n'),
  };
}

function formatResult(result) {
  if (result === undefined) return 'undefined';
  if (typeof result === 'string') return result;
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}
