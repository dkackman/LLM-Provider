// provider-agent/src/session-tracker.js
// LLM proxy + per-session usage tracking via WebSocket with the platform.

import WebSocket from 'ws';
import axios from 'axios';
import { buildWsUrl } from './auth.js';
import { ensureModelLoaded, getCurrentModel, getCurrentPort, stopLlamaServer } from './llama-manager.js';

// Module-level idle unload timer — a new session-start can cancel
// the unload scheduled by the previous session-end.
let idleUnloadTimer = null;

function cancelIdleUnload() {
  if (idleUnloadTimer) {
    clearTimeout(idleUnloadTimer);
    idleUnloadTimer = null;
  }
}

function scheduleIdleUnload(config) {
  cancelIdleUnload();
  const seconds = Number(config?.idleUnloadSeconds);
  // 0 or negative = keep the model in VRAM indefinitely
  if (!Number.isFinite(seconds) || seconds <= 0) return;
  console.log(`   💤 No active session — unloading llama-server in ${seconds}s to free VRAM`);
  idleUnloadTimer = setTimeout(async () => {
    idleUnloadTimer = null;
    try {
      await stopLlamaServer();
      console.log(`   🧹 llama-server unloaded — VRAM freed`);
    } catch (err) {
      console.error(`   ⚠️  Error unloading llama-server: ${err.message}`);
    }
  }, seconds * 1000);
}

const RECONNECT_BASE_MS = 2000;
const RECONNECT_MAX_MS = 60_000;

export function startSessionProxy({ gpuId, config }) {
  let reconnectDelay = RECONNECT_BASE_MS;
  let heartbeatTimer = null;
  let ws = null;
  let stopped = false;

  const sessions = new Map();  // sessionId -> { modelName, tokensIn, tokensOut, startedAt, ready }

  function safeSend(payload) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  function connect() {
    const wsUrl = buildWsUrl(config, gpuId);
    ws = new WebSocket(wsUrl);

    ws.on('open', () => {
      console.log(`   ✅ Platform WS connected (gpu ${gpuId})`);
      reconnectDelay = RECONNECT_BASE_MS;
      heartbeatTimer = setInterval(() => safeSend({ type: 'heartbeat', ts: Date.now() }), 30_000);
    });

    ws.on('message', async (data) => {
      let msg;
      try { msg = JSON.parse(data.toString()); }
      catch (_) { return; }

      if (msg.type === 'hello') return;

      if (msg.type === 'session-start') {
        const modelName = msg.payload?.modelName;
        // New session starting — cancel any pending idle unload
        cancelIdleUnload();
        sessions.set(msg.sessionId, {
          modelName,
          tokensIn: 0,
          tokensOut: 0,
          startedAt: Date.now(),
          ready: false,
        });

        const alreadyLoaded = getCurrentModel() === modelName;
        if (!alreadyLoaded) {
          safeSend({ type: 'session-loading', sessionId: msg.sessionId, modelName });
          console.log(`   ⏳ Session ${msg.sessionId}: loading ${modelName}...`);
        }

        try {
          const { swapped } = await ensureModelLoaded(config, modelName);
          const s = sessions.get(msg.sessionId);
          if (s) s.ready = true;
          safeSend({
            type: 'session-ready',
            sessionId: msg.sessionId,
            modelName,
            coldStart: swapped,
          });
          console.log(`   ▶️  Session ${msg.sessionId} ready (${modelName}${swapped ? ', cold' : ', warm'})`);
        } catch (err) {
          sessions.delete(msg.sessionId);
          safeSend({
            type: 'session-error',
            sessionId: msg.sessionId,
            error: `Model load failed: ${err.message}`,
          });
          console.error(`   ❌ Session ${msg.sessionId}: ${err.message}`);
        }
        return;
      }

      if (msg.type === 'llm-request') {
        const s = sessions.get(msg.sessionId);
        if (!s || !s.ready) {
          safeSend({ type: 'llm-error', sessionId: msg.sessionId, error: 'session not ready' });
          return;
        }
        try {
          const response = await axios.post(
            `http://127.0.0.1:${getCurrentPort() || config.localLlamaPort}/v1/chat/completions`,
            msg.payload,
            { responseType: 'stream', timeout: 120_000 },
          );

          response.data.on('data', chunk => {
            safeSend({ type: 'llm-chunk', sessionId: msg.sessionId, data: chunk.toString() });
          });
          response.data.on('end', () => {
            safeSend({ type: 'llm-done', sessionId: msg.sessionId });
          });
          response.data.on('error', err => {
            safeSend({ type: 'llm-error', sessionId: msg.sessionId, error: err.message });
          });
        } catch (err) {
          safeSend({ type: 'llm-error', sessionId: msg.sessionId, error: err.message });
        }
        return;
      }

      if (msg.type === 'benchmark-start') {
        const { modelName, prompt, maxTokens = 30 } = msg;
        console.log(`   🧪 Benchmark requested for: ${modelName}`);

        // Reuse benchmark from setup if available (saves 1-2 min)
        const localModel = (config.models || []).find(m => m.name === modelName);
        if (localModel?.benchmark?.passed) {
          console.log(`   ♻️  Reusing setup benchmark: ${localModel.benchmark.tokensPerSec} tok/s`);
          safeSend({
            type: 'benchmark-result',
            modelName,
            loadTimeMs: localModel.benchmark.loadTimeMs || 0,
            latencyMs: localModel.benchmark.inferenceMs || 0,
            totalTokens: 0,
            tokensPerSec: localModel.benchmark.tokensPerSec,
            response: localModel.benchmark.response || 'GPU rental test ok',
          });
          return;
        }

        const t0 = Date.now();
        try {
          await ensureModelLoaded(config, modelName);
          const tLoaded = Date.now();
          const res = await axios.post(
            `http://127.0.0.1:${getCurrentPort() || config.localLlamaPort}/v1/chat/completions`,
            {
              model: modelName,
              messages: [{ role: 'user', content: prompt }],
              max_tokens: maxTokens,
              temperature: 0,
              stream: false,
              // Disable thinking at the template level (Qwen 3+) — without this
              // the template injects <think>...</think> and the model burns
              // all its tokens on reasoning before answering.
              chat_template_kwargs: { enable_thinking: false },
            },
            { timeout: 90_000 },
          );
          const tDone = Date.now();
          const msg = res.data?.choices?.[0]?.message || {};
          const text = [msg.reasoning_content, msg.content].filter(Boolean).join(' ');
          const totalTokens = res.data?.usage?.completion_tokens || text.split(/\s+/).length;
          const inferenceMs = tDone - tLoaded;
          const tokensPerSec = totalTokens / (inferenceMs / 1000);

          // Fetch the actual n_ctx loaded by llama-server (may differ from config
          // if the model's n_ctx_train is smaller than requested).
          let actualCtx = null;
          try {
            const port = getCurrentPort() || config.localLlamaPort;
            const props = await axios.get(`http://127.0.0.1:${port}/props`, { timeout: 5000 });
            const d = props.data || {};
            actualCtx = d.default_generation_settings?.n_ctx
              ?? d.n_ctx_per_seq
              ?? d.default_generation_settings?.params?.n_ctx
              ?? null;
          } catch (_) { /* /props may not be available on older builds */ }

          safeSend({
            type: 'benchmark-result',
            modelName,
            loadTimeMs: tLoaded - t0,
            latencyMs: inferenceMs,
            totalTokens,
            tokensPerSec: Math.round(tokensPerSec * 10) / 10,
            response: text,
            actualCtx,
          });
          console.log(`   ✅ Benchmark OK: ${tokensPerSec.toFixed(1)} tok/s, ${inferenceMs}ms`);
        } catch (err) {
          safeSend({ type: 'benchmark-error', modelName, error: err.message });
          console.error(`   ❌ Benchmark failed: ${err.message}`);
        }
        return;
      }

      if (msg.type === 'session-end') {
        const s = sessions.get(msg.sessionId);
        if (s) {
          const durationSec = Math.floor((Date.now() - s.startedAt) / 1000);
          console.log(`   ⏹  Session ${msg.sessionId} ended (${durationSec}s)`);
          sessions.delete(msg.sessionId);
        }
        // No more active sessions: schedule an llama-server unload to free VRAM.
        // Cancelled by any new session-start that arrives within the window.
        // Default: 5 minutes (config.idleUnloadSeconds).
        if (sessions.size === 0) {
          scheduleIdleUnload(config);
        }
        return;
      }
    });

    ws.on('close', (code, reason) => {
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
      if (stopped) return;

      const reasonStr = reason?.toString() || '';
      console.log(`   ⚠️  WS closed (${code} ${reasonStr}), reconnecting in ${reconnectDelay}ms`);

      if (code === 1008) {
        console.error('   ❌ WS auth rejected — check authToken and that the GPU is registered');
        return;
      }

      setTimeout(connect, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
    });

    ws.on('error', (err) => {
      console.error('   WS error:', err.message);
    });
  }

  connect();

  return {
    stop() {
      stopped = true;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (ws) try { ws.close(1000, 'shutdown'); } catch (_) {}
    },
  };
}
