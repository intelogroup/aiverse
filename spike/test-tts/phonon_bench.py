# Phonon 31M English (gradium/phonon-31m-en, Apache-2.0) through the official ptts runtime, CPU only. Time to first audio chunk + real-time factor.
import ptts, time, statistics, os
tts = ptts.TTS("hf://gradium/phonon-31m-en", lang="en", quant="q8")
VOICE = "default"
texts = ["Sure, heading to stall three now.", "I am not sure about that door. Let me take a look first.", "Stop."]
def once(text):
    t = time.perf_counter(); first = None; n = 0
    with tts.stream(text, voice=VOICE) as audio:
        sr = audio.sample_rate
        for pcm in audio:
            if first is None: first = (time.perf_counter() - t) * 1000
            n += len(pcm)
    total = (time.perf_counter() - t) * 1000
    return first, total, n / sr
once("warm up.")
for text in texts:
    r = [once(text) for _ in range(5)]
    f = statistics.median(x[0] for x in r); tot = statistics.median(x[1] for x in r); dur = r[0][2]
    print(f"{text[:44]!r:48} first chunk {f:5.0f} ms | full {tot:5.0f} ms for {dur:4.2f} s audio | RTF {tot/1000/dur:.2f}")
tts.save("phonon-sample.wav", texts[0], voice=VOICE); print("cores", os.cpu_count())
