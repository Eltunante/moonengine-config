#!/usr/bin/env node
/**
 * MOONENGINE 1.5 — Daily Zero-Cost YouTube Canary & Signed Remote Config Generator.
 * Runs in GitHub Actions (free tier) or locally.
 * - Tests Android VisionOS SABR Fast-Path (/visitor_id + /player)
 * - Tests Windows ANDROID Fast-Path + multi-range probe (0 KB & 2 MB anti-403)
 * - Checks upstream yt-dlp and NewPipeExtractor releases
 * - Signs docs/engine-config.json with ECDSA P-256 (SHA256withECDSA)
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const TEST_VIDEOS = ['dQw4w9WgXcQ', '9bZkp7q19f0', 'jNQXAC9IVRw', 'U5HAEzEk8QM'];
const SEARCH_PROBES = [
  { label: 'normal', query: 'rammstein du hast' },
  { label: 'ageGated', query: 'rammstein pussy' },
];
const VISIONOS_CLIENT = {
  clientName: 'VISIONOS',
  clientVersion: process.env.VISIONOS_CLIENT_VERSION || '1.02',
  clientScreen: 'WATCH',
  platform: 'MOBILE',
  deviceMake: 'Apple',
  deviceModel: process.env.VISIONOS_DEVICE_MODEL || 'RealityDevice14,1',
  osName: 'visionOS',
  osVersion: process.env.VISIONOS_OS_VERSION || '25.6.0.23O471',
  userAgent:
    process.env.VISIONOS_USER_AGENT ||
    'com.google.visionos.youtube/1.02(RealityDevice14,1; U; CPU visionOS 25_6_0 like Mac OS X; ES)',
};

const ANDROID_CLIENT = {
  clientName: 'ANDROID',
  clientVersion: process.env.ANDROID_CLIENT_VERSION || '20.10.38',
  androidSdkVersion: 34,
  userAgent: 'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip',
};

function randomCpn() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let out = '';
  const bytes = crypto.randomBytes(16);
  for (let i = 0; i < 16; i++) out += chars[bytes[i] % chars.length];
  return out;
}

async function fetchJson(url, opts = {}, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { ok: res.ok, status: res.status, json };
  } catch (err) {
    return { ok: false, status: 0, error: err?.message || String(err), json: null };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchVisionOsVisitorData() {
  const payload = {
    context: {
      client: {
        clientName: VISIONOS_CLIENT.clientName,
        clientVersion: VISIONOS_CLIENT.clientVersion,
        clientScreen: VISIONOS_CLIENT.clientScreen,
        platform: VISIONOS_CLIENT.platform,
        deviceMake: VISIONOS_CLIENT.deviceMake,
        deviceModel: VISIONOS_CLIENT.deviceModel,
        osName: VISIONOS_CLIENT.osName,
        osVersion: VISIONOS_CLIENT.osVersion,
        hl: 'es',
        gl: 'ES',
        utcOffsetMinutes: 0,
      },
      request: { useSsl: true, internalExperimentFlags: [] },
      user: { lockedSafetyMode: false },
    },
  };
  const res = await fetchJson('https://www.youtube.com/youtubei/v1/visitor_id?prettyPrint=false', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': VISIONOS_CLIENT.userAgent,
      'X-Goog-Api-Format-Version': '2',
    },
    body: JSON.stringify(payload),
  });
  return res.json?.responseContext?.visitorData || null;
}

async function probeVisionOs(videoId, visitorData) {
  const start = Date.now();
  const cpn = randomCpn();
  const payload = {
    context: {
      client: {
        clientName: VISIONOS_CLIENT.clientName,
        clientVersion: VISIONOS_CLIENT.clientVersion,
        clientScreen: VISIONOS_CLIENT.clientScreen,
        platform: VISIONOS_CLIENT.platform,
        deviceMake: VISIONOS_CLIENT.deviceMake,
        deviceModel: VISIONOS_CLIENT.deviceModel,
        osName: VISIONOS_CLIENT.osName,
        osVersion: VISIONOS_CLIENT.osVersion,
        visitorData,
        hl: 'es',
        gl: 'ES',
        utcOffsetMinutes: 0,
      },
      request: { useSsl: true, internalExperimentFlags: [] },
      user: { lockedSafetyMode: false },
    },
    videoId,
    cpn,
    contentCheckOk: true,
    racyCheckOk: true,
  };
  const res = await fetchJson(`https://www.youtube.com/youtubei/v1/player?prettyPrint=false&id=${videoId}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': VISIONOS_CLIENT.userAgent,
      'X-Goog-Api-Format-Version': '2',
    },
    body: JSON.stringify(payload),
  });
  const ms = Date.now() - start;
  const playStatus = res.json?.playabilityStatus?.status || `HTTP_${res.status}`;
  const sabr = res.json?.streamingData?.serverAbrStreamingUrl || '';
  const ucfg = res.json?.playerConfig?.mediaCommonConfig?.mediaUstreamerRequestConfig?.videoPlaybackUstreamerConfig || '';
  const adaptive = res.json?.streamingData?.adaptiveFormats || [];
  const hasVideo = adaptive.some((f) => String(f.mimeType || '').startsWith('video/'));
  const hasAudio = adaptive.some((f) => String(f.mimeType || '').startsWith('audio/'));
  const ok = playStatus === 'OK' && sabr.startsWith('https://') && ucfg.length > 0 && hasVideo && hasAudio;
  return { videoId, ok, ms, playStatus, hasSabr: sabr.startsWith('https://'), adaptiveCount: adaptive.length };
}

async function probeRange(url, range, userAgent) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Range: range, 'User-Agent': userAgent },
      signal: ctrl.signal,
    });
    const contentRange = res.headers.get('content-range') || '';
    let total = 0;
    const m = /\/(\d+)$/.exec(contentRange);
    if (m) total = Number(m[1]) || 0;
    try { await res.body?.cancel(); } catch {}
    return { status: res.status, total };
  } catch {
    return { status: 0, total: 0 };
  } finally {
    clearTimeout(timer);
  }
}

async function probeAndroidMultiRange(videoId) {
  const start = Date.now();
  const payload = {
    videoId,
    context: {
      client: {
        clientName: ANDROID_CLIENT.clientName,
        clientVersion: ANDROID_CLIENT.clientVersion,
        androidSdkVersion: ANDROID_CLIENT.androidSdkVersion,
        hl: 'es',
        gl: 'ES',
      },
    },
    contentCheckOk: true,
    racyCheckOk: true,
  };
  const res = await fetchJson('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': ANDROID_CLIENT.userAgent,
      'X-YouTube-Client-Name': '3',
      'X-YouTube-Client-Version': ANDROID_CLIENT.clientVersion,
    },
    body: JSON.stringify(payload),
  });
  const ms = Date.now() - start;
  const playStatus = res.json?.playabilityStatus?.status || `HTTP_${res.status}`;
  const formats = [...(res.json?.streamingData?.formats || []), ...(res.json?.streamingData?.adaptiveFormats || [])];
  const direct = formats.find((f) => typeof f.url === 'string' && f.url.startsWith('https://') && String(f.mimeType || '').startsWith('video/'));
  if (playStatus !== 'OK' || !direct) {
    return { videoId, ok: false, ms, playStatus, headStatus: 0, deep2mbStatus: 0 };
  }
  const head = await probeRange(direct.url, 'bytes=0-2047', ANDROID_CLIENT.userAgent);
  let deepStatus = head.status;
  if (head.status === 206 && head.total > 2_600_000) {
    const deep = await probeRange(direct.url, 'bytes=2097152-2099199', ANDROID_CLIENT.userAgent);
    deepStatus = deep.status;
  }
  return {
    videoId,
    ok: head.status === 206 && (deepStatus === 206 || deepStatus === 200),
    ms,
    playStatus,
    headStatus: head.status,
    deep2mbStatus: deepStatus,
  };
}

async function probeSearch(query) {
  const start = Date.now();
  const payload = {
    context: {
      client: {
        clientName: 'WEB',
        clientVersion: '2.20250101.00.00',
        hl: 'es',
        gl: 'ES',
      },
    },
    query,
  };
  const res = await fetchJson('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const ms = Date.now() - start;
  const sections = res.json?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
  let videoCount = 0;
  let ageGatePromo = false;
  for (const s of sections) {
    for (const it of (s?.itemSectionRenderer?.contents || [])) {
      if (it?.videoRenderer) videoCount++;
      const promo = (it?.backgroundPromoRenderer?.title?.runs || []).map((r) => r.text).join('');
      if (/edad|age|sign in|inicia sesi/i.test(promo)) ageGatePromo = true;
    }
  }
  return {
    query,
    ms,
    httpStatus: res.status,
    videoCount,
    ageGatePromo,
    status: videoCount > 0 ? 'OK' : (ageGatePromo ? 'AGE_GATED' : 'EMPTY_OR_BLOCKED'),
  };
}

async function fetchUpstreamVersions() {
  const headers = { 'User-Agent': 'MOONENGINE-Canary/1.5', Accept: 'application/vnd.github+json' };
  const [ytdlp, npe] = await Promise.all([
    fetchJson('https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest', { headers }, 6000),
    fetchJson('https://api.github.com/repos/libre-tube/NewPipeExtractor/commits?per_page=1', { headers }, 6000),
  ]);
  return {
    ytdlpLatest: ytdlp.json?.tag_name || null,
    newPipeExtractorLatestSha: Array.isArray(npe.json) && npe.json[0]?.sha ? String(npe.json[0].sha).slice(0, 7) : null,
  };
}

function loadPrivateKeyPem() {
  const keyArgIdx = process.argv.indexOf('--key');
  if (keyArgIdx !== -1 && process.argv[keyArgIdx + 1]) {
    return fs.readFileSync(process.argv[keyArgIdx + 1], 'utf8');
  }
  const envKey = process.env.MOONENGINE_CONFIG_PRIVATE_KEY || '';
  if (envKey.trim()) return envKey.replace(/\\n/g, '\n');
  throw new Error('Missing MOONENGINE_CONFIG_PRIVATE_KEY env var or --key <path>');
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  console.log(`[MOONENGINE Canary 1.6] Running live probes${dryRun ? ' (DRY-RUN)' : ''}...`);
  const visitorData = await fetchVisionOsVisitorData();
  const visionResults = [];
  for (const id of TEST_VIDEOS) {
    visionResults.push(visitorData ? await probeVisionOs(id, visitorData) : { videoId: id, ok: false, ms: 0, playStatus: 'NO_VISITOR' });
  }
  const androidResults = [];
  for (const id of TEST_VIDEOS) {
    androidResults.push(await probeAndroidMultiRange(id));
  }
  const searchResults = {};
  for (const sp of SEARCH_PROBES) {
    searchResults[sp.label] = await probeSearch(sp.query);
  }
  const upstream = await fetchUpstreamVersions();

  const visionOkCount = visionResults.filter((r) => r.ok).length;
  const androidOkCount = androidResults.filter((r) => r.ok).length;
  const androidHybridOk = visionOkCount >= 1;
  const windowsHybridOk = androidOkCount >= 1;

  // Note: GitHub Actions cloud runner IPs occasionally receive LOGIN_REQUIRED, HTTP 429,
  // or transient network/5xx failures from YouTube. Only disable hybrid paths automatically
  // if YouTube actively returns a structural break rather than cloud-IP or transient errors.
  const isTransientOrCloudIpStatus = (status) => {
    const s = String(status || '');
    return (
      s === 'LOGIN_REQUIRED' ||
      s === 'NO_VISITOR' ||
      s === 'HTTP_0' ||
      s === 'HTTP_429' ||
      /^HTTP_5\d\d$/.test(s)
    );
  };

  const visionStructuralBreak =
    !androidHybridOk &&
    visionResults.every((r) => !isTransientOrCloudIpStatus(r.playStatus));

  const windowsStructuralBreak =
    !windowsHybridOk &&
    androidResults.every(
      (r) =>
        !isTransientOrCloudIpStatus(r.playStatus) &&
        r.headStatus !== 0 &&
        r.headStatus !== 429 &&
        r.deep2mbStatus !== 0 &&
        r.deep2mbStatus !== 429
    );

  const now = new Date();
  const payload = {
    schema: 1,
    issuedAt: now.getTime(),
    issuedAtIso: now.toISOString(),
    minRecommendedVersion: '1.5',
    android: {
      hybridEnabled: !visionStructuralBreak,
      visionOsClientVersion: VISIONOS_CLIENT.clientVersion,
      visionOsDeviceModel: VISIONOS_CLIENT.deviceModel,
      visionOsOsVersion: VISIONOS_CLIENT.osVersion,
      circuitBreakerThreshold: 2,
      circuitBreakerCooldownMs: 15 * 60 * 1000,
    },
    windows: {
      hybridEnabled: !windowsStructuralBreak,
      androidClientVersion: ANDROID_CLIENT.clientVersion,
      circuitBreakerThreshold: 2,
      circuitBreakerCooldownMs: 15 * 60 * 1000,
    },
    upstream: {
      ytdlpLatest: upstream.ytdlpLatest,
      newPipeExtractorLatestSha: upstream.newPipeExtractorLatestSha,
    },
    canary: {
      checkedAt: now.toISOString(),
      visionOsPassed: `${visionOkCount}/${TEST_VIDEOS.length}`,
      windows2mbPassed: `${androidOkCount}/${TEST_VIDEOS.length}`,
      visionOsStatuses: visionResults.map((r) => r.playStatus),
      windowsStatuses: androidResults.map((r) =>
        r.playStatus === 'OK' ? `OK:${r.headStatus}/${r.deep2mbStatus}` : r.playStatus
      ),
      searchNormal: `${searchResults.normal.status} (${searchResults.normal.videoCount})`,
      searchAgeGated: `${searchResults.ageGated.status} (${searchResults.ageGated.videoCount})`,
      status: androidHybridOk
        ? 'OK'
        : visionStructuralBreak
          ? 'DEGRADED_AUTO_DISABLED'
          : 'CLOUD_IP_OR_TRANSIENT',
    },
  };

  console.log('VisionOS results:', JSON.stringify(visionResults));
  console.log('Windows 2MB results:', JSON.stringify(androidResults));
  console.log('Search results:', JSON.stringify(searchResults));
  console.log('Upstream:', JSON.stringify(upstream));

  if (dryRun) {
    console.log('Dry-run payload preview:', JSON.stringify(payload.canary, null, 2));
    return;
  }

  const payloadJson = JSON.stringify(payload);
  const payloadBytes = Buffer.from(payloadJson, 'utf8');
  const privateKeyPem = loadPrivateKeyPem();
  const signature = crypto.sign('sha256', payloadBytes, privateKeyPem);

  // Self-verify before writing
  const publicKey = crypto.createPublicKey(privateKeyPem);
  const verified = crypto.verify('sha256', payloadBytes, publicKey, signature);
  if (!verified) throw new Error('Self-verification of ECDSA signature failed!');

  const envelope = {
    schema: 1,
    algorithm: 'ECDSA-P256-SHA256',
    payloadBase64: payloadBytes.toString('base64'),
    signature: signature.toString('base64'),
    preview: payload,
  };

  const outArgIdx = process.argv.indexOf('--out');
  const outPath =
    outArgIdx !== -1 && process.argv[outArgIdx + 1]
      ? process.argv[outArgIdx + 1]
      : path.join(process.cwd(), 'docs', 'engine-config.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(envelope, null, 2) + '\n', 'utf8');

  console.log('VisionOS results:', JSON.stringify(visionResults));
  console.log('Windows 2MB results:', JSON.stringify(androidResults));
  console.log('Upstream:', JSON.stringify(upstream));
  console.log('Signed config written & self-verified at:', outPath);
}

main().catch((err) => {
  console.error('[MOONENGINE Canary 1.5] FATAL:', err);
  process.exit(1);
});
