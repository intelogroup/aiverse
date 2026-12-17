# ElevenLabs time-to-first-audio via the HTTP stream endpoint, on a reused connection. The API key is injected by the sandbox proxy, never in this file.
import os, time, statistics, sys, requests
S = requests.Session()
VOICE = "CwhRBWXzGAHq8TQ4Fs17"
TEXT = "Sure, heading to stall three now."
def run(model, n=8):
    ttfa, total, nbytes = [], [], 0
    for i in range(n + 1):
        t = time.perf_counter()
        r = S.post(f"https://api.elevenlabs.io/v1/text-to-speech/{VOICE}/stream?output_format=pcm_24000", json={"text": TEXT, "model_id": model}, stream=True, timeout=30)
        if r.status_code != 200: print(model, "HTTP", r.status_code, r.text[:200]); return
        first = None; b = 0
        for chunk in r.iter_content(chunk_size=None):
            if chunk and first is None: first = time.perf_counter() - t
            b += len(chunk)
        if i == 0: continue   # warm-up: connection + TLS
        ttfa.append(first * 1000); total.append((time.perf_counter() - t) * 1000); nbytes = b
    ttfa.sort()
    print(f"{model:24s} first audio: median {statistics.median(ttfa):.0f} ms  min {ttfa[0]:.0f}  max {ttfa[-1]:.0f}   full clip {statistics.median(total):.0f} ms for {nbytes/48000:.2f}s of audio")
for m in sys.argv[1:] or ["eleven_flash_v2_5", "eleven_turbo_v2_5", "eleven_multilingual_v2"]: run(m)
