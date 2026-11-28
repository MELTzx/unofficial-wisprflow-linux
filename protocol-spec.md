# Wispr Flow clean-room Linux client — extracted protocol spec (v2, M1-complete)

Source: static extraction from genuine Wispr Flow Windows bundle v1.6.1337 (`app.asar`, SHA-pinned to Wispr's own `latest.json`). All facts verified against the extracted bundle; extraction scripts in `tools/`, parsed schema in `extracted/flow-api-schema.json`.

## 1. Auth — device-code flow (NOT direct Supabase OTP)

The app's Supabase anon key is a **redacted stub in the shipped bundle** (`"eyJhbG...BWG8"`); Supabase-js is bundled but the login path users see is device-code via Wispr's own API:

1. Client mints a UUID `device_code` (persists it, 15 min expiry: `9e5` ms).
2. Opens in browser: `https://wisprflow.ai/login?device_code=<uuid>&auto_signin=true&skip_default_trial=true&grant_weekly_bonus=true`
3. Polls `GET https://wisprflow.ai/api/device/poll?device_code=<uuid>` (fallback path; primary is SSE `GET https://wisprflow.ai/device/stream?device_code=<uuid>`).
   Poll response JSON: `{status:"complete", access_token, refresh_token}` (status `pending` until approved).
4. `access_token` is a Supabase JWT carrying `session_id` claim. Used as `Authorization: Bearer <token>` on API/gRPC calls.
5. Token refresh: supabase-js `/auth/v1/token?grant_type=refresh_token` exists in bundle but needs the (redacted) anon key — **M1 stance: re-run device-code login when expired.** `/api/v1/auth/sessions/migrate` (WorkOS migration) noted; not needed for M1.

UNVERIFIED-BY-EXTRACTION (verify live in M1): exact poll path prefix — `requestWithoutAuth("get","/device/poll")` implies `{baseWebUrl}/api/device/poll`; try `/api/device/poll` then `/device/poll`.

## 2. Dictation transport — gRPC (Baseten-hosted, default route)

- Default route (no feature flags): `model-v31pl413.grpc.api.baseten.co:443` (TLS), environment `production`.
- Edge-proxy variant: `inference.wisprflow.com` via `GET https://inference-info.wisprflow.com/dictation_url.txt` (8 s timeout). Allowlist also has a Modal host.
- Service: `flow_api.v1.TranscriptionService`
  - `Transcribe` — unary
  - `TranscribeStream` — bidi streaming (`stream Request` returns `stream Response`)
- Call metadata (headers), verbatim from `getRpcOptions`:
  - `authorization: Bearer <supabase_access_token>`
  - `baseten-authorization: Api-Key <static key, redacted>` (static value embedded in the official app as exported const `Fo`; extract it from your own copy of the bundle)
  - `baseten-model-id: model-v31pl413` (`model-${RT}`)
  - `x-baseten-environment: production`
  - `disable-formatting: false|true`
  - `flow-debug: false`
- Channel options (`@grpc/grpc-js`):
  - `grpc.keepalive_time_ms: 4000`, `grpc.keepalive_timeout_ms: 2000..4000`, `grpc.keepalive_permit_without_calls: 1`, `grpc.http2.max_pings_without_data: 0`, `grpc.http2.min_time_between_pings_ms: 4000`, `grpc.http2.min_ping_interval_without_data_ms: 4000`
- Constants: stream deadline ≈ 180 s (`STREAM_DEADLINE_MS = 20 + 3×60000`), heartbeat timeout 4 s (2 s post-commit), commit-completion backstop 20 min, max dictation 1260 s, `basetenChunkSizeSeconds = 28`, `RECORDING_SAMPLE_RATE = 16000`.

## 3. Messages (protobuf, `flow_api.v1`)

Wire-complete schema: `proto/flow_api.proto` (hand-transcribed from `extracted/flow-api-schema.json`, 35 messages + 13 enums). Key shapes:

- `Request{1 init Init, 2 context Context, 3 payload Payload, 4 commit Commit(enum), 5 proxy_received_timestamp Timestamp}`
- `Init{1 metadata Metadata, 2 preferences Preferences, 3 state State}`
- `Metadata{1 user_id(uuid), 2 session_id(uuid), 3 request_id(uuid), 4 audio_encoding enum, 5 environment enum, 6 client Client, 7 debug bool, 8 referral_code, 9 always_wait_scribe}`
- `Client{1 name string, 2 platform enum Platform, 3 version Version{major,minor,patch uint32}}`
- `Payload{ oneof audio { 1 audio_packets AudioPackets, 2 audio_file AudioFile } }`
- `AudioPackets{1 items repeated bytes (required 1..18000)}`
- `Commit` enum: `UNSPECIFIED=0, TRUE=1, FALSE=2`
- `Response{1 result Result, 2 state State, 3 all_states repeated State, 4 heartbeat Heartbeat}`
- `Result{1 output Transcription, 4 signature_status, 5 status ResultStatus, 6 stats, 7 transcript_origin, 8 server_address}`
- `Transcription{1 html, 2 plaintext, 3 num_tokens, 4 languages rep enum, 5 confidence float, 6 language_detection_low_confidence}`
- `ResultStatus` enum: `UNSPECIFIED=0, FORMATTED=1, ERROR=2, RAW_TRANSCRIPT=3`
- `Heartbeat{1 audio_received_seconds float, 2 commit_ack bool}`
- `State{2 raw_text Text, 3 formatted_text Text, 4 confidence enum, ...}` (partial results stream through `state`)

Enum note: `Language` values 1..52 verified; `enca`(ENGLISH_CA) / `dech`(GERMAN_SWISS) exist with numbers >52 not extracted (not needed for M1: send `[ENGLISH_US=1]`).

## 4. Stream sequence (as the official client does it)

1. Open `TranscribeStream` with the metadata above.
2. Send `Request{init}` (metadata + preferences + empty state), optionally `Request{context}` (app/textbox for formatting quality).
3. Stream `Request{payload:{audioPackets:{items:[...]}}}` as audio arrives, in real time.
4. Server streams back `Response{state}` (partial) then `Response{result}` (final) plus `Response{heartbeat}` every ~4 s (`audioReceivedSeconds`, `commitAck`).
5. To finish: send `Request{commit:TRUE}`; wait for result with `commit_ack:true` heartbeat / final result. Deadline backstop 20 min.
6. Audio may also be sent in ≤28 s chunks with periodic `commit:FALSE` — client sends `commit:TRUE` exactly once at the end.

## 5. Audio format

- Capture: **16 kHz, mono, s16le PCM** (`chunkMs = byteLength/32` ⇒ 16 samples/ms; `RECORDING_SAMPLE_RATE=16000`).
- Wire encoding `audio_encoding`: **WAV(1) = raw PCM s16le 16 kHz mono chunks** (official client's retry-index-0 default; `useOpus` is feature-flag-gated and falls back to WAV).
- OPUS(2): live path is 16 kHz/2ch `Application.AUDIO` @64 kbps (incremental worker) — **not needed for M1; WAV is the default the server must accept.**
- A "packet" = one capture chunk (32 bytes/ms). `AudioPackets.items` takes 1..18000 packets per Request.

## 6. Compatibility decisions (flagged for Melvin)

- `Client.platform` enum has **no LINUX member** (`UNSPECIFIED=0, MACOS=1, WIN32=2, IOS=3, ANDROID=4, WEB=5, API=6`). M1 sends `name:"Wispr Flow", platform:MACOS` for maximal server-acceptance testing — wire-format mimicry for protocol compatibility only; our repo/docs stay honest about being a clean-room Linux client. If the server later bans clients by platform, this is the knob to revisit.
- `user_id` = Supabase user UUID from the JWT `sub` claim; `session_id` fresh UUID per app run; `request_id` fresh UUID per dictation.
- No attestation/integrity headers observed anywhere in the extraction — only the metadata above.

## 7. Extraction recipe (repeatable)

- Parse `flow_api` schema region: `tools/parse_region.py` (brace-matching parser over `.webpack/main/index.js`, region starts at `Te=function(e){return e[e.UNSPECIFIED=0]=\"UNSPECIFIED\",e[e.MACOS=1]`).
- Grep recipes: enums `e[e.NAME=n]="NAME"`; services `super("flow_api.v1.X",...)`; metadata wiring search `getRpcOptions`; device auth search `device_code`.
- Source .deb cached at `cache/scratch/wispr-audit/` (`deb-root/usr/lib/wispr-flow/resources/app.asar`; extract with `npx --yes @electron/asar extract`).

## 8. Live-verified results (21 Nov 2026, fake-token probes — safe by construction)

- `GET https://inference-info.wisprflow.com/dictation_url.txt` → 200 `inference.wisprflow.com`
- `GET https://api.wisprflow.ai/device/poll?device_code=<uuid>` → 200 `{"status":"pending","access_token":null,...}` (poll host is `api.wisprflow.ai`, NOT the marketing domain; `wisprflow.ai/device/poll` is a 404 page)
- gRPC `model-v31pl413.grpc.api.baseten.co:443`, our metadata + framing → `PERMISSION_DENIED "Authentication required."` (code 7) — auth gate reached
- gRPC `inference.wisprflow.com:443`, real path → `UNAUTHENTICATED "invalid token"` (code 16); bogus method → `UNIMPLEMENTED` (code 12) ⇒ **path + metadata wiring verified; token validation is the only remaining gate**
- Conclusion: server-side accepts clean-room clients up to credential validation. M1 go/no-go = **GO** pending a real (throwaway-account) login.
