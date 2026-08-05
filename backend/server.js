import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { execFile } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import os from 'os';
import fs from 'fs';
import { randomUUID } from 'crypto';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const app = express();

// ---------------------------------------------------------------------
// IMPORTANT: Railway (and most cloud hosts) sit the app behind a reverse
// proxy, which adds an X-Forwarded-For header. Without telling Express
// to trust that proxy, express-rate-limit throws a validation error on
// almost every request (ERR_ERL_UNEXPECTED_X_FORWARDED_FOR), flooding
// the logs and effectively breaking rate limiting / crashing under load.
// "1" means: trust exactly one hop of proxy (Railway's own edge proxy).
// ---------------------------------------------------------------------
app.set('trust proxy', 1);

app.use(cors());
app.use(express.json());

// ---------------------------------------------------------------------
// Only allow requests for the three supported platforms. This is both
// an abuse-prevention measure and a scope guard: this server is only
// meant to proxy the platforms it was built and tested for.
// ---------------------------------------------------------------------
const ALLOWED_HOSTS = [/(^|\.)tiktok\.com$/, /(^|\.)instagram\.com$/, /(^|\.)pinterest\.[a-z.]+$/, /(^|\.)pin\.it$/];

function isAllowedUrl(url) {
  try {
    const { hostname, protocol } = new URL(url);
    if (protocol !== 'https:') return false;
    return ALLOWED_HOSTS.some((re) => re.test(hostname));
  } catch {
    return false;
  }
}

// Basic rate limiting to keep the yt-dlp process pool from being abused.
const extractLimiter = rateLimit({ windowMs: 60 * 1000, max: 20 });
const downloadLimiter = rateLimit({ windowMs: 60 * 1000, max: 40 });

// ---------------------------------------------------------------------
// POST /api/extract  { url }
// Runs `yt-dlp -j <url>` and returns normalized metadata + format list.
// ---------------------------------------------------------------------
app.post('/api/extract', extractLimiter, (req, res) => {
  const { url } = req.body || {};

  if (!url || typeof url !== 'string' || !isAllowedUrl(url)) {
    return res.status(400).json({
      error: 'رابط غير مدعوم. الرجاء إدخال رابط صحيح من تيك توك أو إنستقرام أو بنترست.',
    });
  }

  execFile(
    'yt-dlp',
    ['-j', '--no-warnings', '--no-playlist', url],
    { timeout: 25000, maxBuffer: 1024 * 1024 * 20 },
    (err, stdout, stderr) => {
      if (err) {
        // ENOENT specifically means the yt-dlp binary isn't installed/on PATH
        // — a deployment/environment problem, not a bad link from the user.
        if (err.code === 'ENOENT') {
          console.error('[yt-dlp missing] yt-dlp binary not found on PATH. Check the Docker build.');
          return res.status(500).json({ error: 'خطأ في إعداد الخادم (أداة الاستخراج غير مثبّتة). تواصل مع مسؤول الموقع.' });
        }
        console.error('[yt-dlp error]', stderr || err.message);
        return res.status(502).json({
          error: 'تعذر جلب المحتوى من المصدر. تأكد من صحة الرابط أو أن المحتوى عام وغير خاص.',
        });
      }

      try {
        const info = JSON.parse(stdout);

        // IMPORTANT: only offer formats that already contain BOTH video and
        // audio (vcodec !== 'none' AND acodec !== 'none'). Many platforms
        // also expose video-only or audio-only streams in the raw format
        // list; picking one of those directly would download a silent
        // video or an audio-only file with no picture. Using AND instead
        // of OR here is the actual fix for that.
        const complete = (info.formats || []).filter(
          (f) => f.url && f.vcodec && f.vcodec !== 'none' && f.acodec && f.acodec !== 'none'
        );

        const formats = complete
          .map((f) => ({
            format_id: f.format_id,
            ext: f.ext,
            height: f.height || 0,
            quality: f.height ? `${f.height}p` : (f.format_note || f.ext || 'جودة قياسية'),
            filesize: f.filesize || f.filesize_approx || null,
          }))
          .sort((a, b) => b.height - a.height)
          // De-duplicate by quality label, keep the largest file for each
          .filter((f, i, arr) => arr.findIndex((x) => x.quality === f.quality) === i)
          .slice(0, 5);

        // Always offer a safe "auto/best" option with no format_id. On
        // download, yt-dlp will pick and merge the best available
        // video+audio itself (via ffmpeg) — this is the most reliable
        // choice and works even when the platform doesn't expose a single
        // pre-muxed high-quality format.
        formats.unshift({ format_id: '', ext: 'mp4', quality: 'الأفضل تلقائيًا', filesize: null });

        res.json({
          title: info.title || null,
          thumbnail: info.thumbnail || null,
          uploader: info.uploader || info.channel || info.uploader_id || null,
          duration: info.duration || null,
          formats,
        });
      } catch (e) {
        console.error('[parse error]', e);
        res.status(500).json({ error: 'خطأ في معالجة بيانات المحتوى.' });
      }
    }
  );
});

// ---------------------------------------------------------------------
// GET /api/download?url=<original page url>&format_id=<id>&filename=...
//
// We used to fetch the platform's raw CDN URL ourselves and pipe it to
// the user. That breaks in practice: TikTok/Instagram CDN links are
// signed and tied to very specific headers/session state, and often
// reject requests coming from cloud/datacenter IPs outright (this is
// why the site showed "تعذر تحميل الملف من المصدر").
//
// The reliable fix: let yt-dlp itself perform the download using the
// *original page URL* (not the raw CDN link) — it already knows how to
// satisfy each platform's specific requirements. We save the result to
// a temp file, stream it to the user, then delete it.
// ---------------------------------------------------------------------
const MIME_BY_EXT = {
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', m4v: 'video/x-m4v',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
};

app.get('/api/download', downloadLimiter, (req, res) => {
  const { url, format_id, filename } = req.query;

  if (!url || typeof url !== 'string' || !isAllowedUrl(url)) {
    return res.status(400).send('رابط غير مدعوم.');
  }

  const jobId = randomUUID();
  const outTemplate = path.join(os.tmpdir(), `qitf-${jobId}.%(ext)s`);

  const args = ['--no-warnings', '--no-playlist', '--merge-output-format', 'mp4', '-o', outTemplate];
  if (format_id && /^[\w.\-+/]+$/.test(String(format_id))) {
    args.push('-f', String(format_id));
  }
  args.push(url);

  execFile('yt-dlp', args, { timeout: 90000, maxBuffer: 1024 * 1024 * 20 }, (err, _stdout, stderr) => {
    if (err) {
      if (err.code === 'ENOENT') {
        console.error('[yt-dlp missing] yt-dlp binary not found on PATH.');
        return res.status(500).send('خطأ في إعداد الخادم (أداة الاستخراج غير مثبّتة).');
      }
      console.error('[yt-dlp download error]', stderr || err.message);
      return res.status(502).send('تعذر تحميل الملف من المصدر. حاول جودة أخرى أو رابطًا آخر.');
    }

    // Find whichever file yt-dlp actually produced (extension varies by format).
    const dir = os.tmpdir();
    const match = fs.readdirSync(dir).find((f) => f.startsWith(`qitf-${jobId}.`));
    if (!match) {
      console.error('[download] yt-dlp reported success but no output file was found');
      return res.status(500).send('تعذر إيجاد الملف بعد التحميل.');
    }

    const filePath = path.join(dir, match);
    const ext = path.extname(match).slice(1).toLowerCase();
    const safeName = (filename ? String(filename).replace(/[^a-zA-Z0-9-_]/g, '') : 'qitf-download') + `.${ext}`;

    res.setHeader('Content-Type', MIME_BY_EXT[ext] || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);

    const cleanup = () => fs.unlink(filePath, () => {});
    const stream = fs.createReadStream(filePath);
    stream.on('error', (e) => {
      console.error('[stream error]', e.message);
      if (!res.headersSent) res.status(500);
      res.end();
      cleanup();
    });
    stream.on('close', cleanup);
    res.on('close', cleanup);
    stream.pipe(res);
  });
});

app.get('/api/health', (_req, res) => res.json({ ok: true }));

app.use(express.static(PUBLIC_DIR));

// Catch-all for client-side routing / direct refreshes on unknown paths.
// Using app.use(...) instead of app.get('*', ...) avoids the wildcard
// route-pattern crash some Express/path-to-regexp version combinations
// throw at startup ("Missing parameter name" errors).
app.use((req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// Last-resort safety net: log and respond instead of letting the
// process crash on an unexpected error in any route handler.
app.use((err, _req, res, _next) => {
  console.error('[unhandled error]', err);
  if (!res.headersSent) res.status(500).json({ error: 'حدث خطأ غير متوقع في الخادم.' });
});

process.on('unhandledRejection', (reason) => {
  console.error('[unhandled rejection]', reason);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`قِطف يعمل على المنفذ ${PORT}`));
