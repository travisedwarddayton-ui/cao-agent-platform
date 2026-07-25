# Voice-note transcriber

Turns WhatsApp voice notes into questions for the CAO agent. Host-side sidecar;
the agents container reaches it over `host.docker.internal:8102`.

## Why it is not in the container

The agents image is a Node service with no ffmpeg and no CUDA, and it should
stay that way. The host already carries `whisper-env` and the cached models, so
this follows the same shape as the gpu-swap service already running on this box.

## Why it is CPU only, permanently

Qwen sits resident on the 4090 at roughly 23.4 of 24.5 GB. Transcribing on the
GPU would mean asking gpu-swap to evict it, so every voice note would unload the
model that has to answer the question and then pay to reload it.

Measured on this box (Ryzen 7 9800X3D, int8, 8 threads):

| audio | transcribe | detected |
|-------|-----------|----------|
| 11.9s English | 1.26s | en (0.98) |
| 6.8s Spanish  | 1.09s | es (0.90) |

A real-time factor near 0.1, against the 1-3s the agent graph already costs. The
GPU buys nothing here. `device="cpu"` is pinned in code and `CUDA_VISIBLE_DEVICES`
is emptied in the unit, so neither a code change nor a config change can move
inference onto the card by accident.

## Model

Multilingual `small`, not `small.en`. This group operates in Miami and its voice
notes are as likely to be Spanish as English; the English-only model
mistranscribes Spanish silently instead of failing. Language is auto-detected per
note and returned so the channel can show what it understood.

## Install

```bash
sudo cp whisper-transcribe.service /etc/systemd/system/
sudo mkdir -p /etc/systemd/system/whisper-transcribe.service.d
sudo tee /etc/systemd/system/whisper-transcribe.service.d/token.conf >/dev/null <<EOF
[Service]
Environment=WHISPER_SIDECAR_TOKEN=$(grep '^WHISPER_SIDECAR_TOKEN=' ../../.env | cut -d= -f2)
EOF
sudo chmod 600 /etc/systemd/system/whisper-transcribe.service.d/token.conf
sudo systemctl daemon-reload
sudo systemctl enable --now whisper-transcribe
```

The token is kept in a root-only drop-in rather than in the unit, so the unit
itself is safe to commit. It must match `WHISPER_SIDECAR_TOKEN` in `.env`.

> `systemctl daemon-reload` revokes `--gpus` access from running containers on
> this box. Nothing here needs the GPU, but if you reload while the agents
> container is up and something else on it was using CUDA, restart that
> container afterwards.

## API

Loopback only, bearer token required.

```
GET  /health      -> {ok, model, device, loaded, maxSeconds}   # never loads the model
POST /transcribe  <- raw audio bytes (OGG/Opus as WhatsApp sends them)
                  -> {text, language, languageProbability, durationSec, elapsedSec, model, device}
```

Errors are refusals, not truncations: `413` over the size or duration cap, `415`
for audio it cannot decode, `401` without the token. A half-transcribed question
answered confidently is worse than a refusal the operator can act on.

Audio is decoded from memory through PyAV, so a voice note never touches the
filesystem.

## Checking it

```bash
curl -s localhost:8102/health
curl -s -H "Authorization: Bearer $TOKEN" --data-binary @note.ogg \
     localhost:8102/transcribe
journalctl -u whisper-transcribe -f
```

## Firewall

`ufw` is active on this box and every host service the agents container reaches
has an explicit rule. Without one, packets are dropped and the container sees a
**timeout rather than a connection refusal** — which reads like a hung service
rather than a blocked port. The rule follows the existing `:8140` sidecar
pattern:

```bash
sudo ufw allow from 172.16.0.0/12 to any port 8102 proto tcp \
  comment 'cao: agents container -> whisper transcriber'
```

Binding is `0.0.0.0` deliberately: `host.docker.internal` resolves to the bridge
gateway (172.17.0.1), so a loopback-only bind is invisible to the container. The
socket is wide but the SOURCE is checked per request, which stays correct if the
Docker bridge is ever renumbered. Verify both directions:

```bash
curl -s localhost:8102/health                     # 200
curl -s -o /dev/null -w '%{http_code}\n' \
     http://$(hostname -I | awk '{print $1}'):8102/health   # 403 from the LAN
```
