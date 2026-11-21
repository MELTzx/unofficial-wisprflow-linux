# wispr-flow-cleanroom (M1)

Clean-room Linux terminal client for the Wispr Flow cloud dictation protocol.
Built from static extraction of the genuine Windows bundle v1.6.1337 — no Wispr
code reused. **Bravix internal; not for distribution.**

## Status (21 Nov 2026)

- [x] Full `flow_api.v1` schema extracted (35 messages, 13 enums) → `proto/flow_api.proto`
- [x] Auth flow reconstructed: device-code via `https://api.wisprflow.ai/device/poll` (live-verified endpoint shape)
- [x] gRPC metadata + channel options extracted verbatim
- [x] Wire selftest green (`npm test`) — proto round-trips, WAV chunking, metadata
- [x] Live endpoint probes (fake token, safe):
  - `model-v31pl413.grpc.api.baseten.co` → `PERMISSION_DENIED "Authentication required."` (auth gate)
  - `inference.wisprflow.com` real path → `UNAUTHENTICATED "invalid token"`; bogus path → `UNIMPLEMENTED`
    ⇒ **service path + metadata wiring proven correct; server processes clean-room clients up to token validation**
- [ ] **PENDING: end-to-end with a real account** (device login needs browser approval; use a throwaway email)

## Usage

```
npm install
node src/cli.js selftest              # local wire tests
node src/cli.js login                 # device-code login (browser)
node src/cli.js probe                 # handshake probe with real token
node src/cli.js transcribe file.wav   # 16 kHz mono WAV -> transcript
node src/cli.js mic                   # live arecord dictation, Ctrl+C to commit
```

## Layout

- `proto/flow_api.proto` — hand-transcribed wire schema (the crown jewel)
- `src/auth.js` — device-code login + token store (`~/.config/wispr-cleanroom/auth.json`, 0600)
- `src/client.js` — TranscribeSession (gRPC bidi), WAV chunker, handshake probe
- `src/cli.js` — CLI entry
- `test/wire.test.js` — offline selftest
- `extracted/flow-api-schema.json` — parsed field tables from the bundle
- `tools/` — extraction scripts (repeatable against a fresh asar)
- `protocol-spec.md` — full protocol documentation (v2)
