/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {
  DEFAULT_SETTINGS,
  matchBackupToolCall,
  matchesUrlPattern,
  validateAgainstSchema,
} from '../shared.js';
import { parseToolFunctionName, runPromptPipeline } from '../ai-runner.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`PASS ${name}`);
}

await test('parseToolFunctionName handles underscores in tool names', () => {
  assert.deepEqual(parseToolFunctionName('_0_video_play_pause'), {
    frameId: 0,
    name: 'video_play_pause',
  });
  assert.deepEqual(parseToolFunctionName('_12_echo_frame'), {
    frameId: 12,
    name: 'echo_frame',
  });
});

await test('matchesUrlPattern handles wildcards and exact origins', () => {
  assert.equal(matchesUrlPattern('https://www.youtube.com/watch?v=1', '*://*/*'), true);
  assert.equal(matchesUrlPattern('https://www.youtube.com/watch?v=1', 'https://*.youtube.com/*'), true);
  assert.equal(matchesUrlPattern('https://example.com/', 'https://*.youtube.com/*'), false);
});

await test('validateAgainstSchema checks types, required, enum, and bounds', () => {
  const schema = {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['play', 'pause'] },
      volume: { type: 'number', minimum: 0, maximum: 1 },
    },
    required: ['action'],
  };
  assert.equal(validateAgainstSchema({ action: 'pause', volume: 0.5 }, schema).valid, true);
  assert.equal(validateAgainstSchema({ volume: 0.5 }, schema).valid, false);
  assert.equal(validateAgainstSchema({ action: 'stop' }, schema).valid, false);
  assert.equal(validateAgainstSchema({ action: 'play', volume: 2 }, schema).valid, false);
});

const sampleVideoTools = [
  { name: 'video_get_state', frameId: 0 },
  { name: 'video_play_pause', frameId: 0 },
  { name: 'video_seek', frameId: 0 },
  { name: 'video_audio', frameId: 0 },
  { name: 'video_speed', frameId: 0 },
  { name: 'video_exit_fullscreen', frameId: 0 },
];

await test('matchBackupToolCall matches common video commands', () => {
  assert.deepEqual(matchBackupToolCall('Pause the video please', sampleVideoTools)?.inputArgs, {
    action: 'pause',
  });
  assert.deepEqual(matchBackupToolCall('skip forward 30 seconds', sampleVideoTools)?.inputArgs, {
    offsetSeconds: 30,
  });
  assert.deepEqual(matchBackupToolCall('rewind 10s', sampleVideoTools)?.inputArgs, {
    offsetSeconds: -10,
  });
  assert.deepEqual(matchBackupToolCall('jump to 1:30', sampleVideoTools)?.inputArgs, {
    timestampSeconds: 90,
  });
  assert.deepEqual(matchBackupToolCall('mute', sampleVideoTools)?.inputArgs, {
    muted: true,
  });
  assert.deepEqual(matchBackupToolCall('set speed to 1.5x', sampleVideoTools)?.inputArgs, {
    playbackRate: 1.5,
  });
});

await test('runPromptPipeline falls back across models on 429 and uses 1-call Fast Mode', async () => {
  const calls = [];
  const executed = [];
  const fakeGenAI = () => ({
    chats: { create: () => ({}) },
    models: {
      generateContent: async ({ model, config }) => {
        calls.push({ model, mode: config.toolConfig?.functionCallingConfig?.mode });
        if (model === 'model-a') {
          throw new Error('429 RESOURCE_EXHAUSTED');
        }
        return {
          functionCalls: [{ name: '_0_video_seek', args: { offsetSeconds: 30 } }],
        };
      },
    },
  });

  const res = await runPromptPipeline({
    tabId: 1,
    message: 'skip 30 seconds',
    tools: sampleVideoTools,
    settings: {
      ...DEFAULT_SETTINGS,
      apiKey: 'fake-key',
      model: 'model-a',
      fallbackModels: ['model-b'],
      fastWebMcpMode: true,
      forceToolCall: true,
      singleCommandMode: true,
    },
    executeTool: async (tabId, name, inputArgs, frameId) => {
      executed.push({ tabId, name, inputArgs, frameId });
      return 'Seeked to 0:30';
    },
    createGenAI: fakeGenAI,
  });

  assert.equal(res.ok, true);
  assert.equal(res.via, 'gemini');
  assert.equal(res.model, 'model-b');
  assert.deepEqual(calls, [
    { model: 'model-a', mode: 'ANY' },
    { model: 'model-b', mode: 'ANY' },
  ]);
  assert.equal(executed.length, 1);
  assert.equal(executed[0].name, 'video_seek');
  assert.equal(res.resultText, 'video_seek: Seeked to 0:30');
});

await test('runPromptPipeline uses 4B backup WebMCP matcher when all Gemini models fail', async () => {
  const executed = [];
  const fakeGenAI = () => ({
    chats: { create: () => ({}) },
    models: {
      generateContent: async () => {
        throw new Error('503 Service Unavailable');
      },
    },
  });

  const res = await runPromptPipeline({
    tabId: 7,
    message: 'pause the video',
    tools: sampleVideoTools,
    settings: {
      ...DEFAULT_SETTINGS,
      apiKey: 'fake-key',
      model: 'model-a',
      fallbackModels: ['model-b'],
      backupMatcherEnabled: true,
    },
    executeTool: async (tabId, name, inputArgs, frameId) => {
      executed.push({ tabId, name, inputArgs, frameId });
      return 'Paused at 0:12';
    },
    createGenAI: fakeGenAI,
  });

  assert.equal(res.ok, true);
  assert.equal(res.via, 'backup');
  assert.equal(executed[0].name, 'video_play_pause');
  assert.deepEqual(executed[0].inputArgs, { action: 'pause' });
  assert.equal(res.resultText, 'Paused at 0:12');
});

console.log(`\n${passed} unit tests passed`);
