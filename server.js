/* ============================================================
 *  MP3/MP4 Downloader — YouTube & Facebook (termasuk Reel)
 *  Arsitektur:
 *    1. KONFIGURASI        : path, konstanta, deteksi Python
 *    2. UTILITAS           : spawnCapture, stream download, sanitasi
 *    3. DETEKSI & FALLBACK : YouTube (yt-dlp + Invidious Companion) & FB
 *    4. ROUTE PREVIEW      : GET  /info      (judul, thumbnail, direct URL)
 *    5. ROUTE PROGRESS     : GET  /progress   (SSE untuk bar progres)
 *    6. ROUTE DOWNLOAD     : POST /download   (yt-dlp / fallback -> downloads)
 *    7. ROUTE KIRIM FILE   : GET  /download-file (header attachment)
 * ============================================================ */

const express = require('express');
const { spawn } = require('cross-spawn');
const ffmpegPath = require('ffmpeg-static');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const dns = require('dns');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

dns.setDefaultResultOrder('ipv4first');

/* ----------------------------------------------------------------
 * 1. KONFIGURASI
 * ---------------------------------------------------------------- */
const app = express();
const PORT = process.env.PORT || 3000;
const DL_DIR = path.join(__dirname, 'downloads');
const FFMPEG_DIR = path.dirname(ffmpegPath);
const COOKIES_FILE = path.join(__dirname, 'cookies.txt');
const MAX_FILE_AGE_MS = 30 * 60 * 1000; // file dihapus setelah 30 menit

if (process.env.COOKIES_TXT && process.env.COOKIES_TXT.trim()) {
  fs.writeFileSync(COOKIES_FILE, process.env.COOKIES_TXT, 'utf8');
} else if (fs.existsSync(COOKIES_FILE) && process.env.RAILWAY_ENVIRONMENT) {
  fs.unlinkSync(COOKIES_FILE);
}

function findPythonExecutable() {
  const candidates = [
    'python3',
    'python',
    'py',
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', 'Python314', 'python.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', 'Python312', 'python.exe'),
  ];
  const working = candidates.find(p => {
    try {
      require('child_process').execFileSync(p, ['--version'], { stdio: 'pipe' });
      return true;
    } catch {
      return false;
    }
  });
  return working || 'python';
}

const PYTHON = findPythonExecutable();

if (!fs.existsSync(DL_DIR)) fs.mkdirSync(DL_DIR, { recursive: true });
app.use(express.json({ limit: '1mb' }));
app.use(express.static('public'));
app.use('/downloads', express.static(DL_DIR));

/* ----------------------------------------------------------------
 * 2. UTILITAS PROSES & STREAM
 * ---------------------------------------------------------------- */
function spawnCapture(command, args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args);
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', d => (stdout += d));
    proc.stderr.on('data', d => (stderr += d));
    proc.on('error', err => reject(err));
    proc.on('close', code => (code === 0 ? resolve(stdout) : reject(new Error(stderr || `Process exited with code ${code}`))));
  });
}

function sanitizeFilename(title) {
  const cleaned = String(title || '')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 75);
  return cleaned || 'Audio_Video';
}

function cleanupOldFiles() {
  try {
    const now = Date.now();
    for (const f of fs.readdirSync(DL_DIR)) {
      const filePath = path.join(DL_DIR, f);
      try {
        if (now - fs.statSync(filePath).mtimeMs > MAX_FILE_AGE_MS) fs.unlinkSync(filePath);
      } catch {}
    }
  } catch {}
}

async function downloadStreamWithProgress(streamUrl, destPath, expectedBytes, onProgress) {
  const res = await fetch(streamUrl, {
    redirect: 'follow',
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Accept: '*/*',
    },
  });
  if (!res.ok || !res.body) {
    throw new Error(`Stream HTTP ${res.status}`);
  }
  const total = Number(res.headers.get('content-length')) || expectedBytes || 0;
  let downloaded = 0;
  let lastEmit = 0;

  const nodeReadable = Readable.fromWeb(res.body);
  nodeReadable.on('data', chunk => {
    downloaded += chunk.length;
    const now = Date.now();
    if (total > 0 && onProgress && now - lastEmit >= 250) {
      lastEmit = now;
      onProgress(Math.min(100, (downloaded / total) * 100));
    }
  });

  await pipeline(nodeReadable, fs.createWriteStream(destPath));
  if (onProgress) onProgress(100);
}

/* ----------------------------------------------------------------
 * 3. DETEKSI LINK & MULTI-TIER YOUTUBE FALLBACK
 * ---------------------------------------------------------------- */
function detectPlatform(url) {
  if (/^https:\/\/(www\.|m\.|music\.|web\.)?(youtube\.com\/(watch\?|embed\/|shorts\/)|youtu\.be\/)/.test(url)) return 'youtube';
  if (/^https:\/\/(www\.|m\.|web\.)?(facebook\.com|fb\.watch)\//.test(url)) return 'facebook';
  return null;
}

function extractYoutubeId(url) {
  try {
    const u = new URL(url);
    if (u.hostname.includes('youtu.be')) {
      return u.pathname.split('/').filter(Boolean)[0]?.slice(0, 11) || null;
    }
    if (u.searchParams.get('v')) {
      return u.searchParams.get('v').slice(0, 11);
    }
    const m = u.pathname.match(/\/(?:shorts|embed)\/([A-Za-z0-9_-]{11})/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

function getFacebookExtraArgs() {
  const args = ['--no-check-certificates', '--geo-bypass', '--restrict-filenames', '--windows-filenames', '--trim-filenames', '80'];
  if (fs.existsSync(COOKIES_FILE)) args.push('--cookies', COOKIES_FILE);
  return args;
}

function getYoutubeExtraArgs() {
  const args = ['--js-runtimes', 'node', '--windows-filenames', '--trim-filenames', '80'];
  if (process.env.BGUTIL_URL) {
    args.push('--extractor-args', `youtubepot-bgutilhttp:base_url=${process.env.BGUTIL_URL}`);
  }
  if (fs.existsSync(COOKIES_FILE)) {
    args.push('--cookies', COOKIES_FILE);
  }
  return args;
}

// Cache instance Invidious & metadata video agar cepat & tahan blokir IP datacenter
const DEFAULT_INVIDIOUS_INSTANCES = [
  'https://yt.chocolatemoo53.com',
];
let cachedInstances = { list: DEFAULT_INVIDIOUS_INSTANCES, expiresAt: 0 };
const videoMetaCache = new Map(); // videoId -> { data, expiresAt }
let ytDlpBlockedUntil = 0;

async function getInvidiousInstances() {
  if (Date.now() < cachedInstances.expiresAt && cachedInstances.list.length) {
    return cachedInstances.list;
  }
  const set = new Set(DEFAULT_INVIDIOUS_INSTANCES);
  if (process.env.INVIDIOUS_URL) set.add(process.env.INVIDIOUS_URL.replace(/\/+$/, ''));
  try {
    const r = await fetch('https://api.invidious.io/instances.json', { signal: AbortSignal.timeout(5000) });
    if (r.ok) {
      const arr = await r.json();
      for (const entry of arr) {
        const meta = entry && entry[1];
        if (meta && meta.type === 'https' && meta.api === true && typeof meta.uri === 'string') {
          set.add(meta.uri.replace(/\/+$/, ''));
        }
      }
    }
  } catch {}
  cachedInstances = { list: Array.from(set), expiresAt: Date.now() + 30 * 60 * 1000 };
  return cachedInstances.list;
}

async function fetchYoutubeViaInvidious(videoId, skipCache = false) {
  if (!skipCache) {
    const cached = videoMetaCache.get(videoId);
    if (cached && Date.now() < cached.expiresAt) return cached.data;
  }
  const instances = await getInvidiousInstances();
  let lastErr = null;
  for (const base of instances) {
    try {
      const r = await fetch(`${base}/api/v1/videos/${encodeURIComponent(videoId)}`, {
        headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(12000),
      });
      if (!r.ok) {
        lastErr = new Error(`${base} HTTP ${r.status}`);
        continue;
      }
      const data = await r.json();
      if (data && data.title && Array.isArray(data.adaptiveFormats) && data.adaptiveFormats.length > 0) {
        const enriched = { ...data, _instance: base };
        videoMetaCache.set(videoId, { data: enriched, expiresAt: Date.now() + 4 * 60 * 1000 });
        return enriched;
      }
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Gagal mengambil stream YouTube dari server fallback');
}

function buildDownloadArgs(url, platform, format, quality, outFile) {
  const args = [url, '-o', outFile, '--ffmpeg-location', FFMPEG_DIR, '--no-overwrites', '--no-warnings', '--newline'];
  if (platform === 'facebook') args.push(...getFacebookExtraArgs());
  else if (platform === 'youtube') args.push(...getYoutubeExtraArgs());

  if (format === 'mp3') {
    const br = (String(quality || '128').replace(/[^\d]/g, '') || '128') + 'k';
    args.push('-x', '--audio-format', 'mp3', '--audio-quality', br, '-f', 'bestaudio/best');
  } else if (platform === 'facebook') {
    const fm = {
      '1440p': 'bestvideo[height<=1440][ext=mp4]+bestaudio/bestvideo[height<=1440]+bestaudio/best',
      '1080p': 'bestvideo[height<=1080][ext=mp4]+bestaudio/bestvideo[height<=1080]+bestaudio/best',
      '720p':  'bestvideo[height<=720][ext=mp4]+bestaudio/bestvideo[height<=720]+bestaudio/hd/sd/best',
      '480p':  'bestvideo[height<=480][ext=mp4]+bestaudio/bestvideo[height<=480]+bestaudio/sd/hd/best',
      '360p':  'bestvideo[height<=360][ext=mp4]+bestaudio/bestvideo[height<=360]+bestaudio/sd/hd/best',
    };
    args.push('-f', (fm[quality] || fm['720p']) + '/best', '--merge-output-format', 'mp4');
  } else {
    const fm = {
      '1440p': 'bestvideo[height<=1440][ext=mp4]+bestaudio[ext=m4a]/best[height<=1440][ext=mp4]/bestvideo[height<=1440]+bestaudio/best',
      '1080p': 'bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/best[height<=1080][ext=mp4]/bestvideo[height<=1080]+bestaudio/best',
      '720p':  'bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/best[height<=720][ext=mp4]/bestvideo[height<=720]+bestaudio/best',
      '480p':  'bestvideo[height<=480][ext=mp4]+bestaudio[ext=m4a]/best[height<=480][ext=mp4]/bestvideo[height<=480]+bestaudio/best',
      '360p':  'bestvideo[height<=360][ext=mp4]+bestaudio[ext=m4a]/best[height<=360][ext=mp4]/bestvideo[height<=360]+bestaudio/best',
    };
    args.push('-f', fm[quality] || fm['720p'], '--merge-output-format', 'mp4');
  }
  return args;
}

/* ----------------------------------------------------------------
 * 4. ROUTE PREVIEW — GET /info?url=...
 * ---------------------------------------------------------------- */
app.get('/info', async (req, res) => {
  const url = String(req.query.url || '').trim();
  const platform = url ? detectPlatform(url) : null;
  if (!platform) return res.status(400).json({ error: 'Link YouTube atau Facebook tidak valid' });

  // Coba yt-dlp terlebih dahulu (kecuali sedang ditandai terblokir sementara di IP cloud)
  if (platform !== 'youtube' || Date.now() >= ytDlpBlockedUntil) {
    try {
      const infoArgs = [url, '--dump-json', '--no-download', '--no-warnings'];
      if (platform === 'facebook') infoArgs.push(...getFacebookExtraArgs());
      else if (platform === 'youtube') infoArgs.push(...getYoutubeExtraArgs());

      const out = await spawnCapture(PYTHON, ['-m', 'yt_dlp', ...infoArgs]);
      const info = JSON.parse(out);

      const mp4Formats = [];
      const seen = new Set();
      for (const f of (info.formats || []).filter(f => f.vcodec !== 'none' && f.acodec !== 'none' && f.ext === 'mp4')) {
        const h = f.height || 0;
        const label = h <= 360 ? '360p' : h <= 480 ? '480p' : h <= 720 ? '720p' : h <= 1080 ? '1080p' : h <= 1440 ? '1440p' : null;
        if (label && !seen.has(label)) {
          mp4Formats.push({ label, formatId: f.format_id, height: h, fps: f.fps || 30 });
          seen.add(label);
        }
      }

      return res.json({
        title: info.title,
        thumbnail: info.thumbnail,
        duration: info.duration,
        directUrl: info.url || (info.formats || []).filter(f => f.vcodec !== 'none').slice(-1)[0]?.url || null,
        mp4: mp4Formats.length ? mp4Formats : [{ label: '720p', formatId: platform === 'facebook' ? 'best' : 'best[ext=mp4]' }],
      });
    } catch (ytErr) {
      if (platform !== 'youtube') {
        return res.status(500).json({ error: ytErr.message });
      }
      if (/not a bot|Sign in|HTTP Error 403/i.test(ytErr.message)) {
        ytDlpBlockedUntil = Date.now() + 10 * 60 * 1000;
      }
    }
  }

  // Fallback otomatis untuk YouTube saat IP cloud terkena bot-check
  try {
    const videoId = extractYoutubeId(url);
    if (!videoId) throw new Error('Video ID YouTube tidak ditemukan');
    const data = await fetchYoutubeViaInvidious(videoId);

    const seen = new Set();
    const mp4Formats = [];
    for (const f of data.adaptiveFormats || []) {
      if (!String(f.type || '').startsWith('video/')) continue;
      const h = parseInt(f.qualityLabel || f.resolution || '0', 10);
      const label = h === 360 ? '360p' : h === 480 ? '480p' : h === 720 ? '720p' : h === 1080 ? '1080p' : h === 1440 ? '1440p' : null;
      if (label && !seen.has(label)) {
        mp4Formats.push({ label, formatId: String(f.itag), height: h, fps: f.fps || 30 });
        seen.add(label);
      }
    }

    const thumb =
      (data.videoThumbnails || []).find(t => t.quality === 'maxresdefault' || t.quality === 'sddefault' || t.quality === 'high')?.url ||
      `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

    return res.json({
      title: data.title,
      thumbnail: thumb.startsWith('http') ? thumb : `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      duration: Number(data.lengthSeconds) || 0,
      directUrl: null,
      mp4: mp4Formats.length ? mp4Formats : [{ label: '720p', formatId: '136' }],
    });
  } catch (fallbackErr) {
    return res.status(500).json({ error: fallbackErr.message });
  }
});

/* ----------------------------------------------------------------
 * 5. ROUTE PROGRESS — Server-Sent Events
 * ---------------------------------------------------------------- */
let progressClients = [];
const recentDlEvents = new Map(); // dlId -> { event, ts }

function broadcast(data) {
  if (data && data.dlId) {
    recentDlEvents.set(data.dlId, { event: data, ts: Date.now() });
    for (const [k, v] of recentDlEvents.entries()) {
      if (Date.now() - v.ts > 5 * 60 * 1000) recentDlEvents.delete(k);
    }
  }
  const msg = `data: ${JSON.stringify(data)}\n\n`;
  progressClients.forEach(client => {
    try { client.write(msg); } catch {}
  });
}

app.get('/progress', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  progressClients.push(res);

  // Kirim state terbaru untuk unduhan yang baru berjalan/selesai (mencegah race condition EventSource)
  for (const [, v] of recentDlEvents.entries()) {
    if (Date.now() - v.ts < 60 * 1000) {
      try { res.write(`data: ${JSON.stringify(v.event)}\n\n`); } catch {}
    }
  }

  req.on('close', () => {
    progressClients = progressClients.filter(c => c !== res);
  });
});

/* ----------------------------------------------------------------
 * 6. ROUTE DOWNLOAD — POST /download
 * ---------------------------------------------------------------- */
function runYtDlpDownload(url, platform, format, quality, downloadId) {
  return new Promise((resolve, reject) => {
    const outFile = path.join(DL_DIR, `%(title)s_${downloadId}.%(ext)s`);
    const args = buildDownloadArgs(url, platform, format, quality, outFile);
    const proc = spawn(PYTHON, ['-m', 'yt_dlp', ...args]);
    let stderrBuf = '';

    const parseProgressChunk = chunk => {
      for (const line of chunk.toString().split(/\r?\n/)) {
        const m = line.match(/\[download\]\s+([\d.]+)%.*?of\s+~?([\d.]+\s*\w+)\s+at\s+([\d.]+\s*\w+\/s)\s+ETA\s+([\d:]+)/);
        if (m) {
          broadcast({ type: 'progress', dlId: downloadId, percent: parseFloat(m[1]), size: m[2], speed: m[3], eta: m[4] });
        } else {
          const mSimple = line.match(/\[download\]\s+([\d.]+)%/);
          if (mSimple) broadcast({ type: 'progress', dlId: downloadId, percent: parseFloat(mSimple[1]), eta: '--' });
        }
        if (line.includes('[ExtractAudio]')) broadcast({ type: 'status', dlId: downloadId, msg: 'Converting to MP3...' });
        if (line.includes('[Merger]')) broadcast({ type: 'status', dlId: downloadId, msg: 'Merging...' });
      }
    };

    proc.stdout.on('data', parseProgressChunk);
    proc.stderr.on('data', chunk => {
      stderrBuf += chunk.toString();
      parseProgressChunk(chunk);
    });
    proc.on('error', err => reject(err));
    proc.on('close', code => {
      if (code !== 0) {
        return reject(new Error(stderrBuf.trim() || `Download failed (exit ${code})`));
      }
      const ext = format === 'mp3' ? '.mp3' : '.mp4';
      const files = fs.readdirSync(DL_DIR)
        .filter(f => f.includes(downloadId) && f.endsWith(ext))
        .sort((a, b) => fs.statSync(path.join(DL_DIR, b)).mtimeMs - fs.statSync(path.join(DL_DIR, a)).mtimeMs);
      const rawFile = files[0];
      if (!rawFile) return reject(new Error('File hasil unduhan tidak ditemukan'));
      const cleanTitle = rawFile.replace(new RegExp('_' + downloadId + '\\.[^.]+$'), '');
      resolve({ rawFile, cleanTitle });
    });
  });
}

function pickBestAudioFormat(adaptiveFormats) {
  const audios = (adaptiveFormats || []).filter(f => String(f.type || '').startsWith('audio/') && f.url);
  if (!audios.length) return null;
  // Prioritaskan audio/mp4 (m4a AAC) dengan bitrate tertinggi
  const mp4Audios = audios.filter(f => String(f.type).includes('audio/mp4')).sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0));
  if (mp4Audios.length) return mp4Audios[0];
  return audios.sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0))[0];
}

function pickBestVideoFormat(adaptiveFormats, targetHeight) {
  const videos = (adaptiveFormats || [])
    .filter(f => String(f.type || '').startsWith('video/') && f.url)
    .map(f => ({
      ...f,
      _h: parseInt(f.qualityLabel || f.resolution || '0', 10) || 0,
      _codecRank: String(f.type).includes('avc1') ? 3 : String(f.type).includes('video/mp4') ? 2 : 1,
    }))
    .filter(f => f._h > 0);

  if (!videos.length) return null;
  const within = videos.filter(v => v._h <= targetHeight);
  const pool = within.length ? within : videos;
  pool.sort((a, b) => {
    if (within.length) {
      if (b._h !== a._h) return b._h - a._h;
    } else if (a._h !== b._h) {
      return a._h - b._h;
    }
    if (b._codecRank !== a._codecRank) return b._codecRank - a._codecRank;
    return Number(b.bitrate || 0) - Number(a.bitrate || 0);
  });
  return pool[0];
}

async function runYoutubeFallbackDownload(url, format, quality, downloadId) {
  const videoId = extractYoutubeId(url);
  if (!videoId) throw new Error('Video ID YouTube tidak valid');

  const ext = format === 'mp3' ? 'mp3' : 'mp4';
  const mp3Bitrate = (String(quality || '128').replace(/[^\d]/g, '') || '128') + 'k';
  const targetHeight = parseInt(String(quality || '720p').replace(/[^\d]/g, ''), 10) || 720;

  let data = await fetchYoutubeViaInvidious(videoId, false);
  const safeTitle = sanitizeFilename(data.title);
  const rawFile = `${safeTitle}_${downloadId}.${ext}`;
  const finalPath = path.join(DL_DIR, rawFile);

  const tryDownloadWithData = async infoData => {
    if (format === 'mp3') {
      const audioFmt = pickBestAudioFormat(infoData.adaptiveFormats);
      if (!audioFmt) throw new Error('Stream audio tidak tersedia');
      const tmpAudio = path.join(DL_DIR, `_tmp_a_${downloadId}.m4a`);
      try {
        broadcast({ type: 'status', dlId: downloadId, msg: 'Mengunduh audio...' });
        await downloadStreamWithProgress(audioFmt.url, tmpAudio, Number(audioFmt.clen) || 0, p => {
          broadcast({ type: 'progress', dlId: downloadId, percent: Math.round(p * 0.88), eta: '--' });
        });
        broadcast({ type: 'status', dlId: downloadId, msg: 'Converting to MP3...' });
        broadcast({ type: 'progress', dlId: downloadId, percent: 92, eta: '--' });
        await spawnCapture(ffmpegPath, [
          '-y', '-i', tmpAudio,
          '-vn', '-acodec', 'libmp3lame', '-b:a', mp3Bitrate, '-ar', '44100',
          finalPath,
        ]);
      } finally {
        if (fs.existsSync(tmpAudio)) try { fs.unlinkSync(tmpAudio); } catch {}
      }
    } else {
      const videoFmt = pickBestVideoFormat(infoData.adaptiveFormats, targetHeight);
      const audioFmt = pickBestAudioFormat(infoData.adaptiveFormats);
      if (!videoFmt || !audioFmt) throw new Error('Stream video/audio tidak tersedia');

      const isVideoMp4 = String(videoFmt.type).includes('video/mp4');
      const isAudioMp4 = String(audioFmt.type).includes('audio/mp4');
      const tmpVideo = path.join(DL_DIR, `_tmp_v_${downloadId}.${isVideoMp4 ? 'mp4' : 'webm'}`);
      const tmpAudio = path.join(DL_DIR, `_tmp_a_${downloadId}.${isAudioMp4 ? 'm4a' : 'webm'}`);

      try {
        broadcast({ type: 'status', dlId: downloadId, msg: `Mengunduh video (${videoFmt.qualityLabel || targetHeight + 'p'})...` });
        await downloadStreamWithProgress(videoFmt.url, tmpVideo, Number(videoFmt.clen) || 0, p => {
          broadcast({ type: 'progress', dlId: downloadId, percent: Math.round(p * 0.72), eta: '--' });
        });
        broadcast({ type: 'status', dlId: downloadId, msg: 'Mengunduh audio...' });
        await downloadStreamWithProgress(audioFmt.url, tmpAudio, Number(audioFmt.clen) || 0, p => {
          broadcast({ type: 'progress', dlId: downloadId, percent: 72 + Math.round(p * 0.18), eta: '--' });
        });
        broadcast({ type: 'status', dlId: downloadId, msg: 'Merging...' });
        broadcast({ type: 'progress', dlId: downloadId, percent: 94, eta: '--' });

        const ffArgs = ['-y', '-i', tmpVideo, '-i', tmpAudio];
        if (isVideoMp4 && isAudioMp4) {
          ffArgs.push('-c:v', 'copy', '-c:a', 'copy');
        } else {
          ffArgs.push(
            '-c:v', isVideoMp4 ? 'copy' : 'libx264',
            ...(isVideoMp4 ? [] : ['-preset', 'veryfast', '-crf', '23']),
            '-c:a', isAudioMp4 ? 'copy' : 'aac',
            ...(isAudioMp4 ? [] : ['-b:a', '192k'])
          );
        }
        ffArgs.push('-movflags', '+faststart', finalPath);
        await spawnCapture(ffmpegPath, ffArgs);
      } finally {
        if (fs.existsSync(tmpVideo)) try { fs.unlinkSync(tmpVideo); } catch {}
        if (fs.existsSync(tmpAudio)) try { fs.unlinkSync(tmpAudio); } catch {}
      }
    }
  };

  try {
    await tryDownloadWithData(data);
  } catch (firstErr) {
    // Refresh URL stream baru bila token dari cache sempat kedaluwarsa
    data = await fetchYoutubeViaInvidious(videoId, true);
    await tryDownloadWithData(data);
  }

  return { rawFile, cleanTitle: data.title || safeTitle };
}

app.post('/download', (req, res) => {
  const { url, format, quality } = req.body || {};
  const platform = url ? detectPlatform(url) : null;
  if (!platform) return res.status(400).json({ error: 'Link YouTube/Facebook tidak valid' });

  const fmt = format === 'mp4' ? 'mp4' : 'mp3';
  const startTime = Date.now();
  const downloadId = crypto.randomBytes(4).toString('hex');

  res.json({ queued: true, dlId: downloadId });

  (async () => {
    try {
      let result = null;
      if (platform !== 'youtube' || Date.now() >= ytDlpBlockedUntil) {
        try {
          result = await runYtDlpDownload(url, platform, fmt, quality, downloadId);
        } catch (ytErr) {
          if (platform !== 'youtube') throw ytErr;
          if (/not a bot|Sign in|HTTP Error 403/i.test(ytErr.message)) {
            ytDlpBlockedUntil = Date.now() + 10 * 60 * 1000;
          }
        }
      }

      if (!result && platform === 'youtube') {
        result = await runYoutubeFallbackDownload(url, fmt, quality, downloadId);
      }

      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      broadcast({
        type: 'done',
        dlId: downloadId,
        file: result.rawFile,
        title: result.cleanTitle,
        elapsed,
      });
      cleanupOldFiles();
    } catch (err) {
      broadcast({
        type: 'error',
        dlId: downloadId,
        msg: err.message || 'Gagal mengunduh file',
      });
    }
  })();
});

/* ----------------------------------------------------------------
 * 7. ROUTE KIRIM FILE — GET /download-file?file=...
 * ---------------------------------------------------------------- */
app.get('/download-file', (req, res) => {
  const name = path.basename(String(req.query.file || ''));
  const filePath = path.join(DL_DIR, name);
  if (!name || name.includes('..') || !fs.existsSync(filePath))
    return res.status(404).json({ error: 'File tidak ditemukan' });

  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/["\\]/g, '')}"`);
  fs.createReadStream(filePath).pipe(res);
});

/* ----------------------------------------------------------------
 * STARTUP
 * ---------------------------------------------------------------- */
app.listen(PORT, () => console.log(`http://localhost:${PORT} (python: ${PYTHON})`));
