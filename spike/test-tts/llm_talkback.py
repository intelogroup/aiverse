# Talk-back latency: LLM (OpenRouter, streamed) -> first sentence -> ElevenLabs first audio. Keys are injected by the sandbox proxy; none in this file.
import json, re, sys, time, statistics, requests
S = requests.Session()
SYSTEM = "You are a calm resident of a small city. Answer in one or two short spoken sentences, plain words, no lists, no emoji."
import os
if os.environ.get("OPENER"): SYSTEM += " Always begin with a 2 to 3 word spoken reaction such as 'Hmm, let me see,' or 'Oh, nice,' or 'Okay, sure,', then continue."
USER = "I just walked up to the tea house. What do you think I should do next?"
VOICE = "CwhRBWXzGAHq8TQ4Fs17"
SENT = re.compile(r"[.!?](\s|$)")
CLAUSE = re.compile(r"[,;:.!?\u2014\u2013](\s|$)")   # first clause boundary, but only after >= 3 words

REASONING_EFFORT = {}   # model -> value found to work for gpt-5.x ("none" first)
def llm(model, n_tokens=80):
    """model is 'oa:<id>' for api.openai.com, anything else goes to OpenRouter."""
    t = time.perf_counter(); first = sentence = clause = None; clause_text = ""; text = ""
    direct = model.startswith("oa:"); name = model[3:] if direct else model
    body = {"model": name, "stream": True, "messages": [{"role": "system", "content": SYSTEM}, {"role": "user", "content": USER}]}
    if direct:
        body["max_completion_tokens"] = n_tokens
        if name.startswith(("gpt-5", "gpt-6")) and name in REASONING_EFFORT: body["reasoning_effort"] = REASONING_EFFORT[name]
        if not name.startswith(("gpt-5", "gpt-6")): body["temperature"] = 0.7
        url = "https://api.openai.com/v1/chat/completions"
    else:
        body["max_tokens"] = n_tokens; body["temperature"] = 0.7; url = "https://openrouter.ai/api/v1/chat/completions"
    r = S.post(url, json=body, stream=True, timeout=60)
    if r.status_code == 400 and direct and name.startswith(("gpt-5", "gpt-6")) and "reasoning_effort" in r.text and name in REASONING_EFFORT:
        return {"error": f"reasoning_effort rejected: {r.text[:200]}"}
    if r.status_code != 200: return {"error": f"HTTP {r.status_code} {r.text[:160]}"}
    for line in r.iter_lines():
        if not line.startswith(b"data: "): continue
        d = line[6:]
        if d == b"[DONE]": break
        try: ch = json.loads(d)
        except Exception: continue
        if ch.get("error"): return {"error": str(ch["error"])[:160]}
        delta = ((ch.get("choices") or [{}])[0].get("delta") or {}).get("content")
        if delta:
            if first is None: first = (time.perf_counter() - t) * 1000
            text += delta
            if sentence is None and SENT.search(text): sentence = (time.perf_counter() - t) * 1000
            if clause is None:
                for m in CLAUSE.finditer(text):
                    if len(text[:m.end()].split()) >= 3: clause = (time.perf_counter() - t) * 1000; clause_text = text[:m.end()].strip(); break
    total = (time.perf_counter() - t) * 1000
    return {"ttft": first, "sentence": sentence if sentence is not None else total, "clause": clause if clause is not None else (sentence if sentence is not None else total), "clause_text": clause_text or text.strip(), "total": total, "text": text.strip()}

def tts_first_audio(text):
    t = time.perf_counter()
    r = S.post(f"https://api.elevenlabs.io/v1/text-to-speech/{VOICE}/stream?output_format=pcm_24000", json={"text": text, "model_id": "eleven_flash_v2_5"}, stream=True, timeout=30)
    if r.status_code != 200: return None
    for c in r.iter_content(chunk_size=None):
        if c: return (time.perf_counter() - t) * 1000
    return None

ASR_MS = 70   # measured earlier: Phonon-2.5 English, warm
models = sys.argv[1:] or ["openai/gpt-4.1-nano", "google/gemini-2.5-flash-lite", "meta-llama/llama-3.1-8b-instruct", "deepseek/deepseek-v4-flash", "openai/gpt-oss-20b", "mistralai/mistral-nemo"]
print(f"{'model':46s} {'1st token':>10s} {'1st sentence':>13s} {'full reply':>11s} {'+TTS 1st audio':>15s} {'=> speech->audio':>17s}  runs")
for m in models:
    if m.startswith(("oa:gpt-5", "oa:gpt-6")):
        for eff in ("none", "minimal", "low"):
            REASONING_EFFORT[m[3:]] = eff
            if "error" not in llm(m, 30): break
    llm(m, 40)  # warm-up (connection + provider route)
    rows = []
    for _ in range(6):
        r = llm(m)
        if "error" in r: print(f"{m:36s} ERROR {r['error']}"); rows = None; break
        s = r["text"]; first = SENT.split(s)[0] + "." if SENT.search(s) else s
        r["tts"] = tts_first_audio(first[:200]); r["tts_clause"] = tts_first_audio(r["clause_text"][:200]); rows.append(r)
    if not rows: continue
    def med(k):
        v = [x[k] for x in rows if x.get(k) is not None]
        return statistics.median(v) if v else float('nan')
    tt, se, to, tts = med("ttft"), med("sentence"), med("total"), med("tts")
    if tt != tt: print(f"{m:36s} no visible content in {len(rows)} runs (reasoning tokens only?) full reply {to:.0f} ms"); continue
    print(f"{m + (' [effort=' + REASONING_EFFORT[m[3:]] + ']' if m[3:] in REASONING_EFFORT else ''):46s} {tt:8.0f}ms {se:11.0f}ms {to:9.0f}ms {tts:13.0f}ms {ASR_MS + se + tts:15.0f}ms  n={len(rows)} min/max sentence {min(x['sentence'] for x in rows):.0f}/{max(x['sentence'] for x in rows):.0f}")
    cl, ct = med("clause"), med("tts_clause")
    words = statistics.median(len(x["clause_text"].split()) for x in rows)
    print(f"    FIRST CLAUSE: ready at {cl:.0f} ms (~{words:.0f} words) + TTS {ct:.0f} ms => speech->audio {ASR_MS + cl + ct:.0f} ms  (vs sentence {ASR_MS + se + tts:.0f} ms, saves {se + tts - cl - ct:.0f} ms)")
    print(f"    clause: {rows[-1]['clause_text']!r}  | full: {rows[-1]['text'][:90]!r}")
