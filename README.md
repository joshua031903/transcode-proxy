# FFmpeg Audio-Only Transcode Proxy

Zero-dependency Node.js companion server for your **Personal Netflix Cloudflare Worker**. It lets **any browser** (Chrome, Edge, Firefox, Safari, mobile) play and switch MKV audio tracks (`EAC3 / DDP 5.1`, `AC3`, `DTS`, `TrueHD`, `FLAC`) live.

How it stays fast:
- **Video stream is copied** (`-c:v copy`) → near-zero CPU usage.
- **Only the selected audio track** is converted to stereo AAC inside fragmented MP4 (`fMP4`).
- Switching tracks or seeking kills the previous FFmpeg process immediately and restarts cleanly at your exact timestamp using fast HTTP Range seeking (`-ss` before `-i`).
- Also extracts embedded text subtitles (SRT/ASS/WebVTT) on the fly via `/subtitle`.

---

## Option A: Run Locally on Windows (Quick Test)

1. Install FFmpeg (one-time):
   ```powershell
   winget install Gyan.FFmpeg
   ```
   *(Open a new PowerShell window afterward so `ffmpeg` and `ffprobe` are in `PATH`.)*
2. Start the proxy:
   ```powershell
   cd C:\Users\joshu\.gemini\antigravity\scratch\personal-netflix-worker\transcode-proxy
   $env:ALLOWED_UPSTREAM_HOSTS="beta.josh3.workers.dev"
   node server.js
   ```
3. On your Worker site, click **Settings (gear icon)**, enter:
   - **FFmpeg Audio Transcode Proxy URL**: `http://localhost:8787`
   - Click **Test Proxy** → **Save Settings**
4. Open any MKV and pick **Track 2 (`[AAC]`)** in the audio dropdown — it switches live at your exact timestamp!

*(Note: if your site is served over HTTPS in Chrome, `http://localhost:8787` is allowed as a secure context! For other devices on your network or public use, deploy Option B over HTTPS.)*

---

## Option B: Deploy with Docker (Railway / Fly.io / Render / Oracle Cloud)

A ready-to-use `Dockerfile` is included in this folder.

### Environment Variables (Recommended)
| Variable | Example | Purpose |
| --- | --- | --- |
| `PORT` | `8787` | Listening port |
| `PROXY_TOKEN` | *(long random string)* | Protects the proxy from unauthorized use |
| `ALLOWED_ORIGINS` | `https://beta.josh3.workers.dev` | CORS allow-list |
| `ALLOWED_UPSTREAM_HOSTS` | `beta.josh3.workers.dev` | SSRF protection — only proxy streams from your Worker |
| `AUDIO_BITRATE` | `192k` | Transcoded AAC bitrate |
| `AUDIO_CHANNELS` | `2` | `2` for browser stereo (recommended) |
| `MAX_CONCURRENT_STREAMS` | `4` | Safety limit on parallel FFmpeg jobs |

### Wire It Into Your Cloudflare Worker (Permanent)
Once deployed (e.g. `https://your-proxy.up.railway.app`):
```powershell
cd C:\Users\joshu\.gemini\antigravity\scratch\personal-netflix-worker
wrangler.cmd secret put TRANSCODE_PROXY_URL
wrangler.cmd secret put TRANSCODE_PROXY_TOKEN
wrangler.cmd deploy
```
*(Or paste them in **Cloudflare Dashboard → Worker → Settings → Variables and Secrets**.)*

### Verify Proxy Health
Open `https://your-proxy.example/health` — you should see:
```json
{ "ok": true, "ffmpeg": true, "ffprobe": true, "activeStreams": 0 }
```
# transcode-proxy
