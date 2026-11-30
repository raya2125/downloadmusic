/* ============================================================
 *  MP3/MP4 Downloader â€” YouTube & Facebook (termasuk Reel)
 *  Arsitektur:
 *    1. KONFIGURASI        : path, konstanta, deteksi Python
 *    2. UTILITAS           : spawnCapture (jalankan proses, ambil output)
 *    3. DETEKSI LINK       : tentukan platform YouTube / Facebook
 *    4. ROUTE PREVIEW      : GET  /info      (judul, thumbnail, direct URL)
 *    5. ROUTE PROGRESS     : GET  /progress   (SSE untuk bar progres)
 *    6. ROUTE DOWNLOAD     : POST /download   (yt-dlp -> folder downloads)
 *    7. ROUTE KIRIM FILE   : GET  /download-file (header attachment)
 * ============================================================ */

const express = require('express');
const { spawn } = require('cross-spawn');
const ffmpegPath = require('ffmpeg-static');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

/* ----------------------------------------------------------------
 * 1. KONFIGURASI
 * ---------------------------------------------------------------- */
const app = express();
const PORT = process.env.PORT || 3000;                                  // port server
const DL_DIR = path.join(__dirname, 'downloads');   // folder hasil sementara
const FFMPEG_DIR = path.dirname(ffmpegPath);        // lokasi ffmpeg untuk merge
const COOKIES_FILE = path.join(__dirname, 'cookies.txt');
const MAX_FILE_AGE_MS = 30 * 60 * 1000;             // file dihapus setelah 30 menit

if (process.env.COOKIES_TXT && process.env.COOKIES_TXT.trim()) {
  fs.writeFileSync(COOKIES_FILE, process.env.COOKIES_TXT, 'utf8');
} else if (fs.existsSync(COOKIES_FILE) && process.env.RAILWAY_ENVIRONMENT) {
  fs.unlinkSync(COOKIES_FILE);
}

/**
 * Cari executable Python yang tersedia di sistem.
 * 'python' sering tidak terdaftar di PATH Windows, jadi kita coba
 * beberapa kandidat (perintah PATH lalu instalasi umum) dan pakai
 * yang pertama berhasil menjalankan `--version`.
 * Output: string path/perintah Python yang valid.
 */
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
 * 2. UTILITAS PROSES
 * ---------------------------------------------------------------- */

/**
 * Jalankan sebuah proses dan kumpulkan outputnya sampai selesai.
 * Parameter:
 *   - command (string) : executable yang dijalankan (mis. PYTHON)
 *   - args    (string[]): argumen command-line
 * Output: Promise<string> berisi seluruh stdout bila exit code 0,
 *         atau reject dengan isi stderr bila gagal.
 */
function spawnCapture(command, args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args);
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', d => (stdout += d));
    proc.stderr.on('data', d => (stderr += d));
    proc.on('close', code => (code === 0 ? resolve(stdout) : reject(new Error(stderr))));
  });
}

/* ----------------------------------------------------------------
 * 3. DETEKSI LINK
 * ---------------------------------------------------------------- */

/**
 * Deteksi platform dari sebuah URL.
 * Parameter:
 *   - url (string) : link dari user
 * Output:
 *   - 'youtube'  : youtube.com/watch|embed|shorts atau youtu.be
 *   - 'facebook' : facebook.com (termasuk /reel, /watch, link share)
 *                  atau fb.watch
 *   - null       : domain tidak dikenal
 */
function detectPlatform(url) {
  if (/^https:\/\/(www\.|m\.|web\.)?(youtube\.com\/(watch\?|embed\/|shorts\/)|youtu\.be\/)/.test(url)) return 'youtube';
  if (/^https:\/\/(www\.|m\.|web\.)?(facebook\.com|fb\.watch)\//.test(url)) return 'facebook';
  return null;
}

/**
 * Kembalikan argumen tambahan yt-dlp khusus Facebook/Reel.
 * - cookies.txt dipakai bila ada (untuk video restricted/login-only)
 * - nama file disanitasi karena judul FB sering berisi karakter
 *   ilegal untuk Windows (Â·, ï½œ, ï¼š) yang membuat penulisan file gagal
 * Output: string[] argumen command-line.
 */
function getFacebookExtraArgs() {
  const args = ['--no-check-certificates', '--geo-bypass', '--restrict-filenames', '--windows-filenames', '--trim-filenames', '80'];
  if (fs.existsSync(COOKIES_FILE))
    args.push('--cookies', COOKIES_FILE);
  return args;
}

function getYoutubeExtraArgs() {
  const args = [];
  if (process.env.BGUTIL_URL) {
    args.push(
      '--extractor-args', `youtubepot-bgutilhttp:base_url=${process.env.BGUTIL_URL}`,
      '--extractor-args', 'youtube:player_client=mweb,web'
    );
  }
  if (fs.existsSync(COOKIES_FILE)) {
    args.push('--cookies', COOKIES_FILE);
  }
  return args;
}

/**
 * Susun argumen yt-dlp sesuai platform + format + kualitas.
 * Parameter:
 *   - url      (string)        : link video
 *   - platform ('youtube'|'facebook')
 *   - format   ('mp3'|'mp4')
 *   - quality  (string)        : '128'..'320' untuk mp3, '360p'..'1080p' untuk mp4
 *   - outFile  (string)        : template output %(title)s_ID.%(ext)s
 * Output: string[] argumen lengkap untuk `yt-dlp`.
 */
function buildDownloadArgs(url, platform, format, quality, outFile) {
  const args = [url, '-o', outFile, '--ffmpeg-location', FFMPEG_DIR, '--no-overwrites', '--no-warnings', '--newline'];
  if (platform === 'facebook') args.push(...getFacebookExtraArgs());
  else if (platform === 'youtube') args.push(...getYoutubeExtraArgs());

  if (format === 'mp3') {
    args.push('-x', '--audio-format', 'mp3', '--audio-quality', (quality || '128') + 'k', '-f', 'bestaudio/best');
  } else if (platform === 'facebook') {
    // Reel FB: format 'sd'/'hd' (tanpa height) + DASH video av01 tanpa audio.
    // Prioritas: mp4 progressive -> DASH video+audio -> hd/sd -> /best
    const fm = {
      '1440p': 'bestvideo[height<=1440][ext=mp4]+bestaudio/bestvideo[height<=1440]+bestaudio/best',
      '1080p': 'bestvideo[height<=1080][ext=mp4]+bestaudio/bestvideo[height<=1080]+bestaudio/best',
      '720p':  'bestvideo[height<=720][ext=mp4]+bestaudio/bestvideo[height<=720]+bestaudio/hd/sd/best',
      '480p':  'bestvideo[height<=480][ext=mp4]+bestaudio/bestvideo[height<=480]+bestaudio/sd/hd/best',
      '360p':  'bestvideo[height<=360][ext=mp4]+bestaudio/bestvideo[height<=360]+bestaudio/sd/hd/best',
    };
    args.push('-f', (fm[quality] || fm['720p']) + '/best', '--merge-output-format', 'mp4');
  } else {
    // YouTube: paksa mp4/m4a agar kompatibel dengan semua player HP/PC
    const fm = {
      '1440p': 'bestvideo[height<=1440][ext=mp4]+bestaudio[ext=m4a]/best[height<=1440][ext=mp4]',
      '1080p': 'bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/best[height<=1080][ext=mp4]',
      '720p':  'bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/best[height<=720][ext=mp4]',
      '480p':  'bestvideo[height<=480][ext=mp4]+bestaudio[ext=m4a]/best[height<=480][ext=mp4]',
      '360p':  'bestvideo[height<=360][ext=mp4]+bestaudio[ext=m4a]/best[height<=360][ext=mp4]',
    };
    args.push('-f', fm[quality] || fm['720p'], '--merge-output-format', 'mp4');
  }
  return args;
}

/* ----------------------------------------------------------------
 * 4. ROUTE PREVIEW â€” GET /info?url=...
 * Mengambil judul, thumbnail, durasi, dan direct URL video.
 * Output JSON: { title, thumbnail, duration, directUrl, mp4[] }
 * ---------------------------------------------------------------- */
app.get('/info', async (req, res) => {
  const url = req.query.url;
  const platform = url ? detectPlatform(url) : null;
  if (!platform) return res.status(400).json({ error: 'Link YouTube atau Facebook tidak valid' });

  try {
    const infoArgs = [url, '--dump-json', '--no-download', '--no-warnings'];
    if (platform === 'facebook') infoArgs.push(...getFacebookExtraArgs());
    else if (platform === 'youtube') infoArgs.push(...getYoutubeExtraArgs());

    const out = await spawnCapture(PYTHON, ['-m', 'yt_dlp', ...infoArgs]);
    const info = JSON.parse(out);

    // Kelompokkan format video+audio mp4 menjadi label kualitas unik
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

    res.json({
      title: info.title,
      thumbnail: info.thumbnail,
      duration: info.duration,
      // direct URL untuk preview <video> di browser (Facebook/Reel)
      directUrl: info.url || (info.formats || []).filter(f => f.vcodec !== 'none').slice(-1)[0]?.url || null,
      mp4: mp4Formats.length ? mp4Formats : [{ label: '720p', formatId: platform === 'facebook' ? 'best' : 'best[ext=mp4]' }],
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ----------------------------------------------------------------
 * 5. ROUTE PROGRESS â€” Server-Sent Events
 * Halaman membuka /progress via EventSource, lalu semua event
 * proses yt-dlp di-broadcast ke semua klien yang terhubung.
 * ---------------------------------------------------------------- */
let progressClients = [];

/**
 * Kirim satu event progres ke semua klien SSE yang terhubung.
 * Parameter:
 *   - data (object) : payload event, mis. { type:'progress', percent, ... }
 * Output: tidak ada (menulis ke tiap response SSE).
 */
const broadcast = data => progressClients.forEach(client => client.write(`data: ${JSON.stringify(data)}\n\n`));

app.get('/progress', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  progressClients.push(res);
  req.on('close', () => { progressClients = progressClients.filter(c => c !== res); });
});

/* ----------------------------------------------------------------
 * 6. ROUTE DOWNLOAD â€” POST /download
 * Body JSON: { url, format: 'mp3'|'mp4', quality }
 * Menjalankan yt-dlp, menyimpan hasil sementara di DL_DIR,
 * mengirim progres via SSE, dan menghapus file lama (>30 menit).
 * ---------------------------------------------------------------- */
app.post('/download', (req, res) => {
  const { url, format, quality } = req.body;
  const platform = url ? detectPlatform(url) : null;
  if (!platform) return res.status(400).json({ error: 'Link YouTube/Facebook tidak valid' });

  const startTime = Date.now();
  const downloadId = crypto.randomBytes(4).toString('hex'); // penanda unik untuk file hasil
  const outFile = path.join(DL_DIR, `%(title)s_${downloadId}.%(ext)s`);
  const args = buildDownloadArgs(url, platform, format, quality, outFile);

  res.json({ queued: true, dlId: downloadId });

  const proc = spawn(PYTHON, ['-m', 'yt_dlp', ...args]);

  // Parse output yt-dlp -> event progres ke browser
  proc.stderr.on('data', chunk => {
    for (const line of chunk.toString().split('\n')) {
      const m = line.match(/\[download\]\s+([\d.]+)%.*?of\s+([\d.]+\s*\w+)\s+at\s+([\d.]+\s*\w+\/s)\s+ETA\s+([\d:]+)/);
      if (m) broadcast({ type: 'progress', dlId: downloadId, percent: parseFloat(m[1]), size: m[2], speed: m[3], eta: m[4] });
      if (line.includes('[ExtractAudio]')) broadcast({ type: 'status', dlId: downloadId, msg: 'Converting to MP3...' });
      if (line.includes('[Merger]')) broadcast({ type: 'status', dlId: downloadId, msg: 'Merging...' });
    }
  });

  proc.on('close', code => {
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    if (code !== 0) {
      broadcast({ type: 'error', dlId: downloadId, msg: `Download failed (exit ${code})` });
      return;
    }
    // Cari file hasil berdasarkan dlId, ambil yang terbaru
    const ext = format === 'mp3' ? '.mp3' : '.mp4';
    const files = fs.readdirSync(DL_DIR)
      .filter(f => f.includes(downloadId) && f.endsWith(ext))
      .sort((a, b) => fs.statSync(path.join(DL_DIR, b)).mtimeMs - fs.statSync(path.join(DL_DIR, a)).mtimeMs);
    // Nama file sebenarnya tetap dipakai untuk URL unduh,
    // tapi kirim juga judul bersih (tanpa sufiks ID acak) untuk riwayat.
    const rawFile = files[0]?.name;
    // Judul bersih: nama file tanpa sufiks ID & ekstensi; hindari fallback "done_xxx"
    const cleanTitle = rawFile
      ? rawFile.replace(new RegExp('_' + downloadId), '').replace(/\.[^.]+$/, '')
      : 'Unduhan ' + new Date().toLocaleTimeString('id-ID');
    broadcast({ type: 'done', dlId: downloadId, file: rawFile || `done_${downloadId}.${ext}`, title: cleanTitle, elapsed });

    // Bersihkan file lama di DL_DIR (> MAX_FILE_AGE_MS)
    const now = Date.now();
    for (const f of fs.readdirSync(DL_DIR)) {
      const filePath = path.join(DL_DIR, f);
      if (now - fs.statSync(filePath).mtimeMs > MAX_FILE_AGE_MS) fs.unlinkSync(filePath);
    }
  });
});

/* ----------------------------------------------------------------
 * 7. ROUTE KIRIM FILE â€” GET /download-file?file=...
 * Mengirim file dari DL_DIR dengan header `Content-Disposition:
 * attachment` agar browser langsung mengunduh (HP/PC).
 * ---------------------------------------------------------------- */
app.get('/download-file', (req, res) => {
  const name = path.basename(String(req.query.file || '')); // cegah path traversal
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
