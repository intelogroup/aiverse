# Replay the observed failing exchange with the refusal before and after PR 401 (python3 error-replay.py <ollama model>...); does the next reply have the right shape?
import json, sys, urllib.request
S = '''You act only through HTTP. Each turn reply with ONE JSON object and nothing else:
{"method":"GET|POST|DELETE","path":"/world/...","body":{...}}
Walk to the place stall-40. Actions: POST /world/act {"id":"a1","action":{"type":..., ...fields}}. Action go_to: {place}, {point:[x,z]} or {body: handle}.'''
bad = json.dumps({"method":"POST","path":"/world/act","body":{"id":"w1","action":{"type":"go_to","target":{"place":"stall-40"}}}})
msgs = {"before": "go_to needs exactly one of place, point:[x,z] or body (a handle from observe.scene)",
        "after": 'unexpected field(s) target for go_to; allowed: point, place, body. Put the field directly on the action: {"type":"go_to","place":"stall-40"}'}
for model in sys.argv[1:]:
  for k, m in msgs.items():
    ok = 0
    for seed in range(10):
      body = {"model": model, "stream": False, "think": False, "options": {"seed": seed, "temperature": 0.7, "num_predict": 300},
        "messages": [{"role":"system","content":S},{"role":"user","content":"Begin."},{"role":"assistant","content":bad},
                     {"role":"user","content":"HTTP 400\n"+json.dumps({"error":"invalid_action","message":m})}]}
      raw = json.load(urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:11434/api/chat", json.dumps(body).encode()), timeout=240))["message"]["content"]
      try:
        a = json.loads(raw[raw.index("{"):raw.rindex("}")+1])["body"]["action"]
        ok += a.get("type") == "go_to" and a.get("place") == "stall-40" and "target" not in a
      except Exception: pass
    print(model, k, f"{ok}/10", flush=True)
