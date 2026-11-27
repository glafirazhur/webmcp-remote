/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Peer } from './js-peer.js';

const PAIRING_STORAGE_KEY = 'webmcpRemotePairing';

const activeTabTitle = document.getElementById('activeTabTitle');
const connBadge = document.getElementById('connBadge');
const pairingToggleBtn = document.getElementById('pairingToggleBtn');
const pairingCard = document.getElementById('pairingCard');
const pairingLinkInput = document.getElementById('pairingLinkInput');
const connectLinkBtn = document.getElementById('connectLinkBtn');
const reconnectBtn = document.getElementById('reconnectBtn');
const forgetBtn = document.getElementById('forgetBtn');

const videoBar = document.getElementById('videoBar');
const videoStateLine = document.getElementById('videoStateLine');
const refreshVideoBtn = document.getElementById('refreshVideoBtn');
const muteToggleBtn = document.getElementById('muteToggleBtn');

const toolCount = document.getElementById('toolCount');
const toolsList = document.getElementById('toolsList');
const refreshStateBtn = document.getElementById('refreshStateBtn');

const autoSendCheckbox = document.getElementById('autoSendCheckbox');
const commandInput = document.getElementById('commandInput');
const speechHint = document.getElementById('speechHint');
const dictateBtn = document.getElementById('dictateBtn');
const sendBtn = document.getElementById('sendBtn');
const clearLogBtn = document.getElementById('clearLogBtn');
const activityLog = document.getElementById('activityLog');

let peer = null;
let conn = null;
let currentTools = [];
let lastMuted = false;
let recognition = null;
let isListening = false;
let reqCounter = 0;

function parsePairingFromUrl(rawUrl) {
  const hash = rawUrl.includes('#') ? rawUrl.split('#')[1] : rawUrl;
  const params = new URLSearchParams(hash);
  const room = params.get('room');
  const token = params.get('token');
  if (!room || !token) return null;
  return { room, token };
}

function loadSavedPairing() {
  const fromHash = parsePairingFromUrl(location.hash);
  if (fromHash) {
    localStorage.setItem(PAIRING_STORAGE_KEY, JSON.stringify(fromHash));
    history.replaceState(null, '', location.pathname + location.search);
    return fromHash;
  }
  try {
    const raw = localStorage.getItem(PAIRING_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function setBadge(state, label) {
  connBadge.className = `badge badge-${state}`;
  connBadge.textContent = label;
}

function addLog(text, kind = '') {
  const div = document.createElement('div');
  div.className = `log-entry ${kind}`;
  div.textContent = text;
  activityLog.prepend(div);
}

function connectToHost(pairing) {
  if (!pairing?.room || !pairing?.token) {
    setBadge('disconnected', 'Not paired');
    pairingCard.hidden = false;
    return;
  }

  if (conn) {
    try {
      conn.close();
    } catch {}
    conn = null;
  }
  if (peer) {
    try {
      peer.destroy();
    } catch {}
    peer = null;
  }

  setBadge('connecting', 'Connecting...');
  peer = new Peer(undefined, {
    debug: 1,
    config: {
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
      ],
    },
  });

  peer.on('open', () => {
    const hostId = `webmcp-${pairing.room}`;
    const c = peer.connect(hostId, { reliable: true });
    conn = c;

    c.on('open', () => {
      c.send({ type: 'AUTH', token: pairing.token });
    });

    c.on('data', (msg) => handleHostMessage(msg));

    c.on('close', () => {
      if (conn === c) {
        setBadge('disconnected', 'Disconnected');
      }
    });

    c.on('error', (err) => {
      setBadge('error', 'Conn error');
      addLog(`Connection error: ${err?.message || err}`, 'err');
    });
  });

  peer.on('error', (err) => {
    setBadge('error', 'Error');
    addLog(`Peer error: ${err?.message || err}`, 'err');
  });
}

function handleHostMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'AUTH_OK') {
    setBadge('connected', 'Connected');
    pairingCard.hidden = true;
    addLog('Connected to computer browser.', 'ok');
    return;
  }
  if (msg.type === 'AUTH_ERROR') {
    setBadge('error', 'Auth failed');
    addLog(`Pairing rejected: ${msg.error}`, 'err');
    pairingCard.hidden = false;
    return;
  }
  if (msg.type === 'STATE_SYNC') {
    activeTabTitle.textContent = msg.tab?.title || msg.tab?.url || 'Active tab';
    renderTools(msg.tools || []);
    return;
  }
  if (msg.type === 'PROMPT_LOG') {
    if (msg.source === 'phone' && !String(msg.text || '').startsWith('User prompt:')) {
      addLog(msg.text);
    }
    return;
  }
  if (msg.type === 'PROMPT_DONE') {
    sendBtn.disabled = false;
    if (msg.ok) {
      const viaLabel = msg.via === 'backup' ? 'via backup' : `via ${msg.model || 'Gemini'}`;
      addLog(`✓ ${msg.resultText || 'Done'} (${viaLabel})`, msg.via === 'backup' ? 'warn' : 'ok');
    } else {
      addLog(`⚠️ ${msg.error || 'Command failed'}`, 'err');
    }
    return;
  }
  if (msg.type === 'TOOL_RESULT') {
    if (!msg.ok) {
      addLog(`⚠️ ${msg.name}: ${msg.error}`, 'err');
      return;
    }
    const text = typeof msg.result === 'string' ? msg.result : JSON.stringify(msg.result);
    if (msg.name === 'video_get_state') {
      try {
        const st = JSON.parse(text);
        if (!st.error) {
          lastMuted = Boolean(st.muted);
          muteToggleBtn.textContent = lastMuted ? '🔊 Unmute' : '🔇 Mute';
          videoStateLine.textContent = `${st.paused ? 'Paused' : 'Playing'} • ${st.currentTimeFormatted || '0:00'}${st.durationFormatted ? ` / ${st.durationFormatted}` : ''} • ${st.playbackRate}x${st.isFullscreen ? ' • Fullscreen' : ''}`;
        }
      } catch {}
    } else {
      addLog(`✓ ${msg.name}: ${text}`, 'ok');
    }
    return;
  }
  if (msg.type === 'ERROR') {
    sendBtn.disabled = false;
    addLog(`⚠️ ${msg.error}`, 'err');
  }
}

function renderTools(tools) {
  currentTools = tools;
  toolCount.textContent = String(tools.length);
  toolsList.innerHTML = '';

  const hasVideo = tools.some((t) => t.name.startsWith('video_'));
  videoBar.hidden = !hasVideo;
  if (hasVideo) {
    executeToolRemote('video_get_state', {});
  }

  if (tools.length === 0) {
    const span = document.createElement('span');
    span.className = 'muted';
    span.textContent = 'No WebMCP tools registered on active tab.';
    toolsList.appendChild(span);
    return;
  }

  for (const tool of tools) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tool-chip';
    btn.textContent = tool.name;
    btn.title = tool.description || tool.name;
    btn.onclick = () => {
      const req = tool.inputSchema?.required;
      if (!Array.isArray(req) || req.length === 0) {
        executeToolRemote(tool.name, {}, tool.frameId ?? 0);
      } else {
        commandInput.value = `Use ${tool.name}`;
        commandInput.focus();
      }
    };
    toolsList.appendChild(btn);
  }
}

function sendPrompt(text) {
  const trimmed = (text || '').trim();
  if (!trimmed) return;
  if (!conn?.open) {
    addLog('Not connected to computer yet.', 'err');
    return;
  }
  const id = `cmd_${++reqCounter}`;
  sendBtn.disabled = true;
  addLog(`You: "${trimmed}"`);
  conn.send({ type: 'PROMPT', id, text: trimmed });
}

function executeToolRemote(name, inputArgs, frameId = null) {
  if (!conn?.open) {
    addLog('Not connected to computer yet.', 'err');
    return;
  }
  const matched = currentTools.find((t) => t.name === name);
  const resolvedFrameId = frameId ?? matched?.frameId ?? 0;
  const id = `tool_${++reqCounter}`;
  conn.send({ type: 'EXECUTE_TOOL', id, name, inputArgs, frameId: resolvedFrameId });
}

// Event wiring
pairingToggleBtn.onclick = () => {
  pairingCard.hidden = !pairingCard.hidden;
};

connectLinkBtn.onclick = () => {
  const parsed = parsePairingFromUrl(pairingLinkInput.value.trim());
  if (!parsed) {
    addLog('Invalid pairing link (missing #room=...&token=...).', 'err');
    return;
  }
  localStorage.setItem(PAIRING_STORAGE_KEY, JSON.stringify(parsed));
  connectToHost(parsed);
};

reconnectBtn.onclick = () => {
  const saved = loadSavedPairing();
  connectToHost(saved);
};

forgetBtn.onclick = () => {
  localStorage.removeItem(PAIRING_STORAGE_KEY);
  if (peer) peer.destroy();
  setBadge('disconnected', 'Not paired');
  addLog('Cleared saved pairing.');
};

sendBtn.onclick = () => {
  const text = commandInput.value;
  commandInput.value = '';
  sendPrompt(text);
};

commandInput.onkeydown = (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendBtn.click();
  }
};

refreshStateBtn.onclick = () => {
  if (conn?.open) conn.send({ type: 'GET_STATE' });
};

refreshVideoBtn.onclick = () => {
  executeToolRemote('video_get_state', {});
};

muteToggleBtn.onclick = () => {
  lastMuted = !lastMuted;
  muteToggleBtn.textContent = lastMuted ? '🔊 Unmute' : '🔇 Mute';
  executeToolRemote('video_audio', { muted: lastMuted });
};

document.querySelectorAll('[data-tool]').forEach((btn) => {
  btn.onclick = () => {
    const name = btn.dataset.tool;
    const args = JSON.parse(btn.dataset.args || '{}');
    executeToolRemote(name, args);
    if (name !== 'video_get_state') {
      setTimeout(() => executeToolRemote('video_get_state', {}), 250);
    }
  };
});

clearLogBtn.onclick = () => {
  activityLog.innerHTML = '';
};

// Voice Dictation (2A: Web Speech API + keyboard mic fallback)
const SpeechRecognitionCtor = window.SpeechRecognition || window.webkitSpeechRecognition;
if (!SpeechRecognitionCtor) {
  dictateBtn.disabled = true;
  speechHint.hidden = false;
  speechHint.textContent = 'Browser speech recognition unavailable here — tap the text box and use your phone keyboard mic.';
} else {
  dictateBtn.onclick = () => {
    if (isListening && recognition) {
      recognition.stop();
      return;
    }
    recognition = new SpeechRecognitionCtor();
    recognition.lang = navigator.language || 'en-US';
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;

    isListening = true;
    dictateBtn.classList.add('listening');
    dictateBtn.textContent = '⏹ Listening...';

    let finalTranscript = '';
    recognition.onresult = (event) => {
      let interim = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const res = event.results[i];
        if (res.isFinal) {
          finalTranscript += res[0].transcript;
        } else {
          interim += res[0].transcript;
        }
      }
      commandInput.value = (finalTranscript || interim).trim();
    };

    recognition.onerror = (event) => {
      addLog(`Mic error: ${event.error}`, 'err');
    };

    recognition.onend = () => {
      isListening = false;
      dictateBtn.classList.remove('listening');
      dictateBtn.textContent = '🎤 Dictate';
      if (autoSendCheckbox.checked && finalTranscript.trim()) {
        const text = finalTranscript.trim();
        commandInput.value = '';
        sendPrompt(text);
      }
    };

    recognition.start();
  };
}

connectToHost(loadSavedPairing());
