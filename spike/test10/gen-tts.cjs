const sherpa = require("sherpa-onnx-node");
const d = "./models/vits-piper-en_US-amy-low";
const tts = new sherpa.OfflineTts({ model: { vits: { model: d+"/en_US-amy-low.onnx", tokens: d+"/tokens.txt", dataDir: d+"/espeak-ng-data" }, numThreads: 2, provider: "cpu" }, maxNumSentences: 1 });
const lines = ["go to stall three","go to stall seven","run to stall twelve","go to stall twenty","stop","stand up","sit down"];
lines.forEach((t,i)=>{ const a = tts.generate({ text: t, sid: 0, speed: 1.0 }); sherpa.writeWave("./wavs/raw"+i+".wav", { samples: a.samples, sampleRate: a.sampleRate }); console.log(i,t,(a.samples.length/a.sampleRate).toFixed(2),a.sampleRate); });
