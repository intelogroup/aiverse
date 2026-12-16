'use strict';
// Talk-back latency: LLM (OpenAI, streamed) -> first sentence / first clause -> ElevenLabs first audio.
// Pure module: the caller passes `fetchImpl` (Electron's net.fetch on a player's PC, Node's fetch in tests) and the keys.
// Keys are only ever put in request headers. They are never logged, returned or written to disk.

const SYSTEM = 'You are a calm resident of a small city. Answer in one or two short spoken sentences, plain words, no lists, no emoji.';
const USER = 'I just walked up to the tea house. What do you think I should do next?';
const SENT = /[.!?](\s|$)/;
const CLAUSE = /[,;:.!?—–](\s|$)/;

const median = (a) => { const v = a.filter((x) => Number.isFinite(x)).sort((x, y) => x - y); return v.length ? v[Math.floor(v.length / 2)] : null; };
const now = () => performance.now();

async function readSSE(res, onData) {
  const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
  for (;;) {
    const { done, value } = await reader.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line.startsWith('data:')) { const d = line.slice(5).trim(); if (d === '[DONE]') { await reader.cancel().catch(() => {}); return; } onData(d); } }
  }
}

async function llm(fetchImpl, key, model, effort, maxTokens = 80) {
  const t = now(); let first = null, sentence = null, clause = null, clauseText = '', text = '';
  const body = { model, stream: true, max_completion_tokens: maxTokens, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: USER }] };
  if (/^gpt-[56]/.test(model)) { if (effort) body.reasoning_effort = effort; } else body.temperature = 0.7;
  const res = await fetchImpl('https://api.openai.com/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: JSON.stringify(body) });
  if (!res.ok) { const msg = (await res.text()).slice(0, 200).replace(/sk-[A-Za-z0-9_-]+/g, 'sk-…'); return { error: `HTTP ${res.status} ${msg}` }; }
  await readSSE(res, (d) => {
    let ch; try { ch = JSON.parse(d); } catch { return; }
    const delta = ch.choices && ch.choices[0] && ch.choices[0].delta && ch.choices[0].delta.content;
    if (!delta) return;
    if (first === null) first = now() - t;
    text += delta;
    if (sentence === null && SENT.test(text)) sentence = now() - t;
    if (clause === null) for (const m of text.matchAll(new RegExp(CLAUSE.source, 'g'))) { const head = text.slice(0, m.index + m[0].length); if (head.trim().split(/\s+/).length >= 3) { clause = now() - t; clauseText = head.trim(); break; } }
  });
  const total = now() - t;
  return { ttft: first, sentence: sentence ?? total, clause: clause ?? sentence ?? total, clauseText: clauseText || text.trim(), total, text: text.trim() };
}

async function tts(fetchImpl, key, voiceId, modelId, text) {
  const t = now();
  const res = await fetchImpl(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream?output_format=pcm_24000`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'xi-api-key': key }, body: JSON.stringify({ text, model_id: modelId }) });
  if (!res.ok) return { error: `HTTP ${res.status} ${(await res.text()).slice(0, 160)}` };
  const reader = res.body.getReader(); let ms = null;
  for (;;) { const { done, value } = await reader.read(); if (done) break; if (value && value.length && ms === null) { ms = now() - t; await reader.cancel().catch(() => {}); break; } }
  return { ms };
}

/** opts: { fetchImpl, openaiKey?, elevenKey?, models: string[], voiceId, ttsModel, runs, asrMs, onProgress } */
async function runLatency(opts) {
  const { fetchImpl, openaiKey, elevenKey, models = [], voiceId = 'CwhRBWXzGAHq8TQ4Fs17', ttsModel = 'eleven_flash_v2_5', runs = 6, asrMs = 70, onProgress = () => {} } = opts;
  const out = { startedAt: new Date().toISOString(), asrMsAssumed: asrMs, ttsModel, voiceId, runs, models: [], elevenOnly: null };
  if (elevenKey) {
    onProgress('ElevenLabs only…');
    const v = []; let err = null;
    for (let i = 0; i < runs + 1; i++) { const r = await tts(fetchImpl, elevenKey, voiceId, ttsModel, 'Sure, heading to the tea house now.'); if (r.error) { err = r.error; break; } if (i > 0) v.push(r.ms); }
    out.elevenOnly = err ? { error: err } : { firstAudioMedianMs: median(v), minMs: Math.min(...v), maxMs: Math.max(...v), samples: v.map(Math.round) };
  }
  if (!openaiKey) return out;
  for (const model of models) {
    const row = { model };
    onProgress(`${model}: warm-up…`);
    let effort = null;
    if (/^gpt-[56]/.test(model)) { for (const e of ['none', 'minimal', 'low']) { const r = await llm(fetchImpl, openaiKey, model, e, 30); if (!r.error) { effort = e; break; } row.effortError = r.error; } row.reasoningEffort = effort; if (!effort) { row.error = row.effortError; out.models.push(row); continue; } }
    const w = await llm(fetchImpl, openaiKey, model, effort, 40); if (w.error) { row.error = w.error; out.models.push(row); continue; }
    const rs = [];
    for (let i = 0; i < runs; i++) {
      onProgress(`${model}: run ${i + 1}/${runs}…`);
      const r = await llm(fetchImpl, openaiKey, model, effort); if (r.error) { row.error = r.error; break; }
      if (elevenKey) {
        const first = (r.text.match(/^[\s\S]*?[.!?](\s|$)/) || [r.text])[0].trim();
        const a = await tts(fetchImpl, elevenKey, voiceId, ttsModel, first.slice(0, 200)); const b = await tts(fetchImpl, elevenKey, voiceId, ttsModel, r.clauseText.slice(0, 200));
        r.ttsSentenceMs = a.ms ?? null; r.ttsClauseMs = b.ms ?? null; if (a.error) row.ttsError = a.error;
      }
      rs.push(r);
    }
    if (rs.length) {
      const m = (k) => median(rs.map((r) => r[k]));
      Object.assign(row, { ttftMs: m('ttft'), sentenceMs: m('sentence'), clauseMs: m('clause'), fullReplyMs: m('total'), ttsSentenceMs: m('ttsSentenceMs'), ttsClauseMs: m('ttsClauseMs'), sentenceSamples: rs.map((r) => Math.round(r.sentence)), sampleReply: rs[rs.length - 1].text.slice(0, 120) });
      if (elevenKey && row.ttsSentenceMs !== null) { row.speechToAudioSentenceMs = Math.round(asrMs + row.sentenceMs + row.ttsSentenceMs); row.speechToAudioClauseMs = Math.round(asrMs + row.clauseMs + row.ttsClauseMs); }
    }
    out.models.push(row);
  }
  return out;
}

module.exports = { runLatency };
