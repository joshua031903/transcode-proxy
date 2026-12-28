/**
 * Personal Netflix — Lightweight FFmpeg Audio-Only Transcode Proxy
 * Zero npm dependencies (uses Node.js built-ins + system ffmpeg/ffprobe).
 *
 * Copies the video stream (`-c:v copy`) for near-zero CPU usage and transcodes
 * ONLY the selected audio track (EAC3/DDP, AC3, DTS, TrueHD, FLAC, etc.) to
 * stereo AAC inside a fragmented MP4 stream that plays in every browser.
 *
 * Endpoints:
 *   GET /health
 *   GET /probe?url=<STREAM_URL>[&token=<PROXY_TOKEN>]
 *   GET /stream?url=<STREAM_URL>&audio=<IDX>[&start=<SEC>][&videoMode=copy|h264][&token=<PROXY_TOKEN>]
 *   GET /subtitle?url=<STREAM_URL>&index=<SUB_IDX>[&start=<SEC>][&token=<PROXY_TOKEN>]
 */

import http from 'node:http';
import { spawn } from 'node:child_process';
import { URL } from 'node:url';

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
const FFMPEG_BIN = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE_BIN = process.env.FFPROBE_PATH || 'ffprobe';
const PROXY_TOKEN = ''; // Disabled — rely on ALLOWED_UPSTREAM_HOSTS + ALLOWED_ORIGINS instead (or restore process.env.PROXY_TOKEN)
const AUDIO_BITRATE = process.env.AUDIO_BITRATE || '192k';
const AUDIO_CHANNELS = String(Number(process.env.AUDIO_CHANNELS) || 2);
const MAX_CONCURRENT = Math.max(1, Number(process.env.MAX_CONCURRENT_STREAMS) || 4);

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '*')
  .split(',')
  .map((s) => s.trim().replace(/\/+$/, ''))
  .filter(Boolean);

const ALLOWED_UPSTREAM_HOSTS = (process.env.ALLOWED_UPSTREAM_HOSTS || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

const activeChildren = new Set();
const activeStreamByKey = new Map();
const activeSubByKey = new Map();
const probeCache = new Map();
const keyframeCache = new Map();
const PROBE_CACHE_TTL_MS = 10 * 60 * 1000;
const KEYFRAME_CACHE_TTL_MS = 10 * 60 * 1000;

function getClientKey(req, upstreamUrl) {
  const fwd = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = fwd || req.socket?.remoteAddress || 'anon';
  return `${ip}|${upstreamUrl}`;
}

function checkBinary(bin) {
  return new Promise((resolve) => {
    try {
      const p = spawn(bin, ['-version'], { stdio: 'ignore' });
      p.on('error', () => resolve(false));
      p.on('close', (code) => resolve(code === 0));
    } catch {
      resolve(false);
    }
  });
}

function getCorsHeaders(req) {
  const origin = req.headers.origin || '';
  let allowOrigin = '*';
  if (!ALLOWED_ORIGINS.includes('*')) {
    allowOrigin = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0] || '';
  }
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Range, X-Proxy-Token',
    'Access-Control-Expose-Headers': 'Content-Type, X-Start-Offset, X-CopyTS',
  };
}

function sendJson(req, res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...getCorsHeaders(req),
  });
  res.end(body);
}

function checkAuth(req, urlObj) {
  if (!PROXY_TOKEN) return true;
  const qTok = urlObj.searchParams.get('token') || '';
  const hTok = req.headers['x-proxy-token'] || '';
  return qTok === PROXY_TOKEN || hTok === PROXY_TOKEN;
}

function isPrivateHost(hostname) {
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.local')) return true;
  if (/^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  return false;
}

function validateUpstreamUrl(rawUrl) {
  if (!rawUrl) return { ok: false, error: 'Missing url parameter' };
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: 'Invalid url parameter' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: 'Only http/https upstream URLs are allowed' };
  }
  const host = parsed.hostname.toLowerCase();
  if (ALLOWED_UPSTREAM_HOSTS.length > 0) {
    const allowed = ALLOWED_UPSTREAM_HOSTS.some((h) => host === h || (h.startsWith('*.') && host.endsWith(h.slice(1))));
    if (!allowed) return { ok: false, error: `Upstream host "${host}" is not in ALLOWED_UPSTREAM_HOSTS` };
  } else if (isPrivateHost(host)) {
    return { ok: false, error: 'Private/loopback upstream hosts are blocked unless listed in ALLOWED_UPSTREAM_HOSTS' };
  }
  return { ok: true, url: parsed.toString() };
}

function killChild(child) {
  if (!child || child.killed) return;
  activeChildren.delete(child);
  try {
    child.kill('SIGTERM');
    setTimeout(() => {
      try {
        if (!child.killed && child.exitCode === null) child.kill('SIGKILL');
      } catch {
        // Ignore already exited
      }
    }, 1500).unref();
  } catch {
    // Ignore
  }
}

function formatChannels(ch) {
  if (ch === 1) return '1.0';
  if (ch === 2) return '2.0';
  if (ch === 6) return '5.1';
  if (ch === 8) return '7.1';
  return ch ? `${ch}ch` : '';
}

function runFfprobe(upstreamUrl) {
  const cached = probeCache.get(upstreamUrl);
  if (cached && Date.now() - cached.ts < PROBE_CACHE_TTL_MS) {
    return Promise.resolve(cached.data);
  }

  return new Promise((resolve, reject) => {
    const args = [
      '-v', 'error',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      '-analyzeduration', '10000000',
      '-probesize', '10000000',
      upstreamUrl,
    ];
    const proc = spawn(FFPROBE_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';

    const timer = setTimeout(() => {
      killChild(proc);
      reject(new Error('ffprobe timed out'));
    }, 25000);

    proc.stdout.on('data', (chunk) => { out += chunk.toString('utf8'); });
    proc.stderr.on('data', (chunk) => { err += chunk.toString('utf8'); });
    proc.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        return reject(new Error(err.trim() || `ffprobe exited with code ${code}`));
      }
      try {
        const raw = JSON.parse(out);
        const streams = raw.streams || [];
        const videoStreams = streams.filter((s) => s.codec_type === 'video');
        const audioStreams = streams.filter((s) => s.codec_type === 'audio');
        const subStreams = streams.filter((s) => s.codec_type === 'subtitle');

        const data = {
          duration: raw.format?.duration ? Number(raw.format.duration) : null,
          format: raw.format?.format_name || '',
          video: videoStreams.map((s, idx) => ({
            index: idx,
            streamIndex: s.index,
            codec: (s.codec_name || '').toUpperCase(),
            width: s.width || null,
            height: s.height || null,
          })),
          audio: audioStreams.map((s, idx) => {
            const lang = (s.tags?.language || 'und').toLowerCase();
            const title = s.tags?.title || '';
            const codec = (s.codec_name || '').toUpperCase();
            const ch = formatChannels(s.channels);
            const labelBase = title || lang.toUpperCase();
            return {
              index: idx,
              streamIndex: s.index,
              lang,
              title,
              codec,
              channels: ch,
              isDefault: Boolean(s.disposition?.default),
              label: `${labelBase}${codec || ch ? ` (${[codec, ch].filter(Boolean).join(' ')})` : ''}`,
            };
          }),
          subtitles: subStreams.map((s, idx) => {
            const codec = (s.codec_name || '').toLowerCase();
            const textSub = ['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text'].includes(codec);
            return {
              index: idx,
              streamIndex: s.index,
              lang: (s.tags?.language || 'und').toLowerCase(),
              title: s.tags?.title || '',
              codec,
              isDefault: Boolean(s.disposition?.default),
              canConvertToVtt: textSub,
            };
          }),
        };
        if (probeCache.size > 100) probeCache.clear();
        probeCache.set(upstreamUrl, { ts: Date.now(), data });
        resolve(data);
      } catch (parseErr) {
        reject(parseErr);
      }
    });
  });
}

function handleStream(req, res, urlObj) {
  const check = validateUpstreamUrl(urlObj.searchParams.get('url'));
  if (!check.ok) return sendJson(req, res, 400, { error: check.error });

  // Immediately preempt any lingering stream from the same viewer + file so rapid seeks never hit 429
  const streamKey = getClientKey(req, check.url);
  const prevChild = activeStreamByKey.get(streamKey);
  if (prevChild) {
    killChild(prevChild);
    activeStreamByKey.delete(streamKey);
  }

  if (activeChildren.size >= MAX_CONCURRENT) {
    return sendJson(req, res, 429, { error: `Proxy busy (max ${MAX_CONCURRENT} concurrent streams)` });
  }

  const audioIdx = Math.max(0, parseInt(urlObj.searchParams.get('audio') || '0', 10) || 0);
  const startSec = Math.max(0, parseFloat(urlObj.searchParams.get('start') || '0') || 0);
  const videoMode = urlObj.searchParams.get('videoMode') === 'h264' ? 'h264' : 'copy';

  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_delay_max', '5',
  ];

  // Fast keyframe HTTP Range seek before input
  if (startSec > 0) {
    args.push('-ss', startSec.toFixed(2));
  }

  args.push(
    '-i', check.url,
    '-map', '0:v:0',
    '-map', `0:a:${audioIdx}?`,
    '-sn',
  );

  if (videoMode === 'h264') {
    args.push(
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '22',
      '-pix_fmt', 'yuv420p',
    );
  } else {
    args.push('-c:v', 'copy');
  }

  args.push(
    '-c:a', 'aac',
    '-ac', AUDIO_CHANNELS,
    '-b:a', AUDIO_BITRATE,
    '-ar', '48000',
    '-avoid_negative_ts', 'make_zero',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    '-f', 'mp4',
    'pipe:1',
  );

  const ffmpeg = spawn(FFMPEG_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  activeChildren.add(ffmpeg);
  activeStreamByKey.set(streamKey, ffmpeg);
  const releaseStream = () => {
    if (activeStreamByKey.get(streamKey) === ffmpeg) activeStreamByKey.delete(streamKey);
  };

  let headersSent = false;
  let stderrBuf = '';

  const startResponse = () => {
    if (headersSent || res.headersSent) return;
    headersSent = true;
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Cache-Control': 'no-store',
      'X-Start-Offset': String(startSec),
      ...getCorsHeaders(req),
    });
  };

  ffmpeg.stdout.on('data', (chunk) => {
    startResponse();
    if (!res.destroyed && !res.writableEnded) {
      if (!res.write(chunk)) {
        ffmpeg.stdout.pause();
        res.once('drain', () => {
          if (!ffmpeg.killed) ffmpeg.stdout.resume();
        });
      }
    }
  });

  ffmpeg.stderr.on('data', (chunk) => {
    if (stderrBuf.length < 2000) stderrBuf += chunk.toString('utf8');
  });

  ffmpeg.on('error', (err) => {
    activeChildren.delete(ffmpeg);
    releaseStream();
    if (!headersSent && !res.headersSent) {
      sendJson(req, res, 500, { error: `Failed to start ffmpeg: ${err.message}` });
    } else if (!res.destroyed) {
      res.end();
    }
  });

  ffmpeg.on('close', (code) => {
    activeChildren.delete(ffmpeg);
    releaseStream();
    if (!headersSent && !res.headersSent) {
      sendJson(req, res, 502, { error: stderrBuf.trim() || `ffmpeg exited with code ${code}` });
    } else if (!res.destroyed && !res.writableEnded) {
      res.end();
    }
  });

  // Kill FFmpeg immediately when the user seeks, switches tracks, or closes player
  req.on('close', () => { releaseStream(); killChild(ffmpeg); });
  res.on('close', () => { releaseStream(); killChild(ffmpeg); });
}

function handleSubtitle(req, res, urlObj) {
  const check = validateUpstreamUrl(urlObj.searchParams.get('url'));
  if (!check.ok) return sendJson(req, res, 400, { error: check.error });
  const subIdx = Math.max(0, parseInt(urlObj.searchParams.get('index') || '0', 10) || 0);
  const startSec = Math.max(0, parseFloat(urlObj.searchParams.get('start') || '0') || 0);

  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-probesize', '2000000',
    '-analyzeduration', '2000000',
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_delay_max', '5',
  ];
  if (startSec > 0) {
    args.push('-ss', startSec.toFixed(2));
  }
  args.push(
    '-i', check.url,
    '-vn', '-an', '-dn',
    '-map', `0:s:${subIdx}`,
    '-copyts',
    '-c:s', 'webvtt',
    '-flush_packets', '1',
    '-f', 'webvtt',
    'pipe:1',
  );

  const subKey = getClientKey(req, check.url);
  const prevSub = activeSubByKey.get(subKey);
  if (prevSub) {
    killChild(prevSub);
    activeSubByKey.delete(subKey);
  }

  const ffmpeg = spawn(FFMPEG_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  activeChildren.add(ffmpeg);
  activeSubByKey.set(subKey, ffmpeg);
  const releaseSub = () => {
    if (activeSubByKey.get(subKey) === ffmpeg) activeSubByKey.delete(subKey);
  };

  let headersSent = false;
  let stderrBuf = '';
  ffmpeg.stdout.on('data', (chunk) => {
    if (!headersSent && !res.headersSent) {
      headersSent = true;
      res.writeHead(200, {
        'Content-Type': 'text/vtt; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
        'X-Start-Offset': String(startSec),
        'X-CopyTS': '1',
        ...getCorsHeaders(req),
      });
    }
    if (!res.destroyed && !res.writableEnded) res.write(chunk);
  });
  ffmpeg.stderr.on('data', (chunk) => {
    if (stderrBuf.length < 1500) stderrBuf += chunk.toString('utf8');
  });
  ffmpeg.on('error', (err) => {
    activeChildren.delete(ffmpeg);
    releaseSub();
    if (!headersSent && !res.headersSent) sendJson(req, res, 500, { error: err.message });
    else if (!res.destroyed) res.end();
  });
  ffmpeg.on('close', (code) => {
    activeChildren.delete(ffmpeg);
    releaseSub();
    if (!headersSent && !res.headersSent) {
      sendJson(req, res, 422, { error: stderrBuf.trim() || `Could not extract subtitle track (exit ${code})` });
    } else if (!res.destroyed && !res.writableEnded) {
      res.end();
    }
  });
  req.on('close', () => { releaseSub(); killChild(ffmpeg); });
  res.on('close', () => { releaseSub(); killChild(ffmpeg); });
}

function findActualKeyframeStart(upstreamUrl, startSec) {
  if (!startSec || startSec <= 0) return Promise.resolve(0);
  const cKey = `${upstreamUrl}|${Math.round(startSec)}`;
  const cached = keyframeCache.get(cKey);
  if (cached && Date.now() - cached.ts < KEYFRAME_CACHE_TTL_MS) {
    return Promise.resolve(cached.actual);
  }
  return new Promise((resolve) => {
    const proc = spawn(FFPROBE_BIN, [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-skip_frame', 'nokey',
      '-read_intervals', `${startSec.toFixed(2)}%+#1`,
      '-show_entries', 'packet=pts_time',
      '-of', 'csv=p=0',
      upstreamUrl,
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    const timer = setTimeout(() => {
      killChild(proc);
      resolve(startSec);
    }, 6000);
    proc.stdout.on('data', (c) => { out += c.toString('utf8'); });
    proc.on('error', () => { clearTimeout(timer); resolve(startSec); });
    proc.on('close', () => {
      clearTimeout(timer);
      const firstLine = out.trim().split(/\r?\n/)[0] || '';
      const val = parseFloat(firstLine.split(',')[0]);
      if (Number.isFinite(val) && val >= 0 && val <= startSec + 0.5) {
        if (keyframeCache.size > 300) keyframeCache.clear();
        keyframeCache.set(cKey, { ts: Date.now(), actual: val });
        resolve(val);
      } else {
        resolve(startSec);
      }
    });
  });
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, getCorsHeaders(req));
    return res.end();
  }

  if (pathname === '/health' || pathname === '/') {
    const [ffmpegOk, ffprobeOk] = await Promise.all([checkBinary(FFMPEG_BIN), checkBinary(FFPROBE_BIN)]);
    return sendJson(req, res, 200, {
      ok: ffmpegOk && ffprobeOk,
      version: '1.0.0',
      ffmpeg: ffmpegOk,
      ffprobe: ffprobeOk,
      authRequired: Boolean(PROXY_TOKEN),
      activeStreams: activeChildren.size,
      maxConcurrent: MAX_CONCURRENT,
    });
  }

  if (!checkAuth(req, urlObj)) {
    return sendJson(req, res, 401, { error: 'Invalid or missing proxy token' });
  }

  if (pathname === '/probe') {
    const check = validateUpstreamUrl(urlObj.searchParams.get('url'));
    if (!check.ok) return sendJson(req, res, 400, { error: check.error });
    try {
      const info = await runFfprobe(check.url);
      return sendJson(req, res, 200, info);
    } catch (err) {
      return sendJson(req, res, 502, { error: err.message || 'ffprobe failed' });
    }
  }

  if (pathname === '/keyframe') {
    const check = validateUpstreamUrl(urlObj.searchParams.get('url'));
    if (!check.ok) return sendJson(req, res, 400, { error: check.error });
    const reqStart = Math.max(0, parseFloat(urlObj.searchParams.get('start') || '0') || 0);
    const actual = await findActualKeyframeStart(check.url, reqStart);
    return sendJson(req, res, 200, { requested: reqStart, actual });
  }

  if (pathname === '/stream') {
    return handleStream(req, res, urlObj);
  }

  if (pathname === '/subtitle') {
    return handleSubtitle(req, res, urlObj);
  }

  sendJson(req, res, 404, { error: 'Not found' });
});

server.listen(PORT, HOST, () => {
  console.log(`Personal Netflix FFmpeg Audio Proxy listening on http://${HOST}:${PORT}`);
  if (!PROXY_TOKEN) console.log('Warning: PROXY_TOKEN is not set (recommended for public deployments).');
  if (!ALLOWED_UPSTREAM_HOSTS.length) console.log('Tip: Set ALLOWED_UPSTREAM_HOSTS=beta.josh3.workers.dev to lock down upstream access.');
});

process.on('SIGINT', () => {
  for (const child of activeChildren) killChild(child);
  process.exit(0);
});
process.on('SIGTERM', () => {
  for (const child of activeChildren) killChild(child);
  process.exit(0);
});
