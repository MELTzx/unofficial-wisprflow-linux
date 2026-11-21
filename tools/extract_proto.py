#!/usr/bin/env python3
"""Extract flow_api.v1 protobuf schemas, supabase config, gRPC wiring from Wispr bundle.

Reads the minified main bundle and pulls out:
- All protobuf-es type definitions (field no/name/kind/T + oneofs)
- Supabase project URL + anon key
- gRPC transport wiring (auth headers, deadlines, user-agent)
- Discovery endpoints + audio encoding constants

Usage: python3 extract_proto.py <path-to-.webpack/main/index.js> [--out FILE]
"""
import re
import json
import sys
import os

def find_type_defs(src):
    """Find all protobuf-es type definitions: new class extends X{constructor(){super("flow_api.v1.Name",[fields]}}
    Field table entries look like {no:1,name:"metadata",kind:"message",T:SomeType} or kind:"scalar",T:9 (scalar kind enum).
    """
    types = []
    # message/type defs: super("flow_api.v1.XXX",[ ... ])
    pat = re.compile(r'super\("flow_api\.v1\.([A-Za-z0-9_]+)",\s*\[(.*?)\]\s*\)', re.DOTALL)
    for m in pat.finditer(src):
        name = m.group(1)
        body = m.group(2)
        fields = []
        # each field: {no:N,name:"x",kind:"...",...} possibly with localName, T, oneof
        fpat = re.compile(r'\{([^{}]*?)\}')
        for fm in fpat.finditer(body):
            fs = fm.group(1)
            def grab(key):
                mm = re.search(key + r':\s*("([^"]*)"|\'([^\']*)\'|([A-Za-z0-9_.]+))', fs)
                if not mm:
                    return None
                return mm.group(2) or mm.group(3) or mm.group(4)
            no = grab("no")
            nm = grab("name")
            kind = grab("kind")
            T = grab("T")
            oneof = grab("oneof")
            if no is None or nm is None:
                continue
            fields.append({
                "no": int(no),
                "name": nm,
                "kind": kind,
                "T": T,
                **({"oneof": oneof} if oneof else {}),
            })
        if fields:
            types.append({"name": name, "fields": fields})
    return types

def find_service_defs(src):
    """Service definitions: new class{...}("flow_api.v1.TranscriptionService",[{name:"Transcribe",...},...])"""
    svcs = []
    pat = re.compile(r'"(flow_api\.v1\.[A-Za-z0-9_]+Service)",\s*(\[.*?\])\s*(?:,|\))', re.DOTALL)
    for m in pat.finditer(src):
        svc = m.group(1)
        body = m.group(2)
        methods = []
        mpat = re.compile(r'\{([^{}]*?)\}')
        for fm in mpat.finditer(body):
            fs = fm.group(1)
            nm = re.search(r'name:\s*"([^"]+)"', fs)
            if not nm:
                continue
            meth = {"name": nm.group(1)}
            if re.search(r'clientStreaming:\s*!0|clientStreaming:\s*true', fs):
                meth["clientStreaming"] = True
            if re.search(r'serverStreaming:\s*!0|serverStreaming:\s*true', fs):
                meth["serverStreaming"] = True
            methods.append(meth)
        svcs.append({"service": svc, "methods": methods})
    return svcs

def find_matches(src, pattern, label, ctx=120, limit=40):
    out = []
    for m in re.finditer(pattern, src):
        s = max(0, m.start() - ctx)
        e = min(len(src), m.end() + ctx)
        out.append({"label": label, "match": m.group(0)[:400], "context": src[s:e].replace("\n", "\\n")[:600]})
        if len(out) >= limit:
            break
    return out

def main():
    if len(sys.argv) < 2:
        print("usage: extract_proto.py <index.js> [--out FILE]")
        sys.exit(1)
    path = sys.argv[1]
    out_path = None
    if "--out" in sys.argv:
        out_path = sys.argv[sys.argv.index("--out") + 1]
    print(f"reading {path} ...", file=sys.stderr)
    src = open(path, encoding="utf-8", errors="replace").read()
    print(f"read {len(src):,} chars", file=sys.stderr)

    result = {}

    print("extracting protobuf type tables ...", file=sys.stderr)
    result["types"] = find_type_defs(src)
    result["services"] = find_service_defs(src)

    probes = {
        "supabase_url": (r'https://[a-z0-9]{20}\.supabase\.co', "supabase url"),
        "supabase_anon": (r'(?:eyJ[A-Za-z0-9_-]{40,}\.eyJ[A-Za-z0-9_-]{40,}\.[A-Za-z0-9_-]{20,})', "jwt-looking anon key"),
        "grpc_auth": (r'(?:authorization|x-api-key|apikey|x-auth|authInterceptor|createRequest)', "grpc auth wiring"),
        "deadline": (r'(?:STREAM_DEADLINE|DEADLINE_MS|deadline)', "deadlines"),
        "user_agent": (r'(?:userAgent|user-agent|x-client|clientVersion|client_version)', "client version headers"),
        "encoding": (r'(?:AudioEncoding|audioEncoding|OPUS|opus)', "audio encoding"),
        "discovery": (r'(?:dictation_url|inference-info|inferenceInfo|DISCOVERY)', "discovery endpoints"),
        "keepalive": (r'(?:keepalive|keepAlive|KEEPALIVE)', "keepalive"),
        "bearer": (r'Bearer\s', "bearer usage"),
    }
    for key, (pat, label) in probes.items():
        print(f"probing {key} ...", file=sys.stderr)
        result[key] = find_matches(src, pat, label, limit=40 if key in ("grpc_auth", "deadline", "user_agent") else 12)

    text = json.dumps(result, indent=1)
    if out_path:
        with open(out_path, "w") as f:
            f.write(text)
        print(f"wrote {out_path} ({len(text):,} chars)", file=sys.stderr)
    else:
        print(text)

if __name__ == "__main__":
    main()
