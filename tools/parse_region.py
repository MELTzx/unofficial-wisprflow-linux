#!/usr/bin/env python3
"""Parse the extracted flow_api protobuf-es module region into a complete schema inventory."""
import re, json, sys

SRC_PATH = "/home/clawdbot/.hermes/profiles/bravix-orchestrator/cache/scratch/wispr-audit/asar-x/.webpack/main/index.js"
_full = open(SRC_PATH, encoding="utf-8", errors="replace").read()
_start = _full.find('Te=function(e){return e[e.UNSPECIFIED=0]="UNSPECIFIED",e[e.MACOS=1]')
_end = _full.find('flow_api.v1.TranscriptionService",[')
src = _full[max(0,_start-200):_end+32000]
print(f"region: {max(0,_start-200)}..{_end+32000} ({len(src)} chars)", file=sys.stderr)

def match_braces(s, start):
    """start at '{', return index of matching '}'"""
    depth = 0
    for i in range(start, len(s)):
        if s[i] == "{": depth += 1
        elif s[i] == "}":
            depth -= 1
            if depth == 0: return i
    return -1

def parse_field_obj(s):
    """parse one {no:..,name:"..",kind:"..",...} object"""
    s = s.strip()
    if s.startswith("{"): s = s[1:]
    if s.endswith("}"): s = s[:-1]
    out = {}
    # tokenize key:value pairs at depth 0
    i = 0
    keys = []
    depth = 0; last = 0
    parts = []
    for i, c in enumerate(s):
        if c in "([{": depth += 1
        elif c in ")]}": depth -= 1
        elif c == "," and depth == 0:
            parts.append(s[last:i]); last = i + 1
    parts.append(s[last:])
    for p in parts:
        m = re.match(r'\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$', p, re.DOTALL)
        if not m: continue
        k, v = m.group(1), m.group(2).strip()
        out[k] = v
    return out

def clean(v):
    m = re.match(r'^"(.*)"$', v, re.DOTALL)
    return m.group(1) if m else v

schema = {}
# message defs
for m in re.finditer(r'super\("(flow_api\.v1\.[A-Za-z0-9_]+)",\s*\[', src):
    name = m.group(1)
    # field array: from '[' to matching ']'
    start = m.end() - 1  # at '['
    depth = 0
    end = -1
    for i in range(start, len(src)):
        if src[i] == "[": depth += 1
        elif src[i] == "]":
            depth -= 1
            if depth == 0:
                end = i; break
    body = src[start+1:end]
    # split top-level field objects
    fields = []
    depth = 0; last = None
    for i, c in enumerate(body):
        if c == "{":
            if depth == 0: last = i
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0 and last is not None:
                obj = parse_field_obj(body[last:i+1])
                if "no" in obj:
                    fields.append(obj)
                # else: sub-object like options payload; ignore
    # resolve T:()=>VAR to type name by scanning nearby refs — instead record var and resolve later
    schema[name] = {"kind": "message", "fields": [
        {"no": int(f["no"]), "name": clean(f.get("name","?")), "kind": f.get("kind"),
         "T": f.get("T"), "repeat": f.get("repeat"), "opt": f.get("opt"), "oneof": f.get("oneof"),
         "key": f.get("K")}
        for f in fields]}

# enum defs
for m in re.finditer(r'(\w+)=function\(e\)\{return ((?:e\[e\.[A-Z_]+=\d+\]="[A-Z_]+",?)+),?e\}\(\{\}\)', src):
    var, body = m.group(1), m.group(2)
    members = [(int(n), nm) for nm, n in re.findall(r'e\[e\.([A-Z_]+)=(\d+)\]="\1"', body)]
    schema[f"@enum:{var}"] = {"kind": "enum", "members": members}

# service def
for m in re.finditer(r'\("flow_api\.v1\.TranscriptionService",\s*\[(.*?)\]\)\s*[;,]', src, re.DOTALL):
    body = m.group(1)
    methods = []
    depth = 0; last = 0
    for i, c in enumerate(body):
        if c == "{":
            if depth == 0: last = i
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0:
                methods.append(body[last:i+1])
    svc = []
    for mm in methods:
        nm = re.search(r'name:"([^"]+)"', mm)
        svc.append({"name": nm.group(1) if nm else "?",
                    "clientStreaming": "clientStreaming:!0" in mm,
                    "serverStreaming": "serverStreaming:!0" in mm,
                    "I": (re.search(r'\bI:(\w+)', mm) or [None,"?"])[1],
                    "O": (re.search(r'\bO:(\w+)', mm) or [None,"?"])[1]})
    schema["TranscriptionService"] = {"kind": "service", "methods": svc}

json.dump(schema, open("/home/clawdbot/.hermes/profiles/bravix-orchestrator/workspace/wispr-flow-linux-cleanroom/extracted/flow-api-schema.json","w"), indent=1)

print(f"messages: {sum(1 for v in schema.values() if v['kind']=='message')}")
print(f"enums: {sum(1 for v in schema.values() if v['kind']=='enum')}")
for k, v in schema.items():
    if v["kind"] == "enum":
        print(f"enum {k}: {v['members']}")
    elif v["kind"] == "service":
        print(f"service: {v['methods']}")
    else:
        fl = ", ".join(f"{f['no']}:{f['name']}({f['kind']}{',T='+str(f['T']) if f['T'] else ''}{',rep' if f.get('repeat') else ''}{' |oneof '+f['oneof'] if f.get('oneof') else ''})" for f in v["fields"])
        print(f"msg {k}: {fl}")
