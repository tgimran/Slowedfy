import express from "express";
import path from "path";
import fs from "fs";
import https from "https";
import http from "http";
import { createServer as createViteServer } from "vite";
import type { PlaylistItem as BasePlaylistItem } from "./src/defaultPlaylist.ts";
import {
  OFFICIAL_PLAYLIST,
  DEFAULT_PLAYLIST_ID as FALLBACK_ID,
  DEFAULT_DRIVE_FOLDER_ID,
  DEFAULT_DRIVE_FOLDER_URL,
} from "./src/defaultPlaylist.ts";
import {
  syncGoogleDriveFolder,
  getCachedDrivePlaylist,
  getLastSyncTime,
  getLastSyncSummary,
  registerSyncUpdateListener,
  extractEmbeddedCoverForTrack,
  downloadAndCacheTrackAudio,
  fastCheckNewDriveUploads,
} from "./src/driveSync.ts";
import {
  recordHeartbeat,
  recordSessionLeave,
  getAnalyticsStats,
  getCachedAnalyticsStatsSync,
  registerSseSession,
  touchSseSession,
  unregisterSseSession,
  registerAnalyticsChangeListener,
  isValidAnalyticsId,
} from "./src/analyticsStore.ts";

const DEFAULT_PLAYLIST_ID = DEFAULT_DRIVE_FOLDER_ID;

export function cleanPlaylistId(input?: string): string {
  if (!input) return DEFAULT_DRIVE_FOLDER_ID;
  const trimmed = input.trim();
  const driveMatch = trimmed.match(/folders\/([a-zA-Z0-9_-]+)/);
  if (driveMatch) return driveMatch[1];
  const listMatch = trimmed.match(/[?&]list=([a-zA-Z0-9_-]+)/);
  if (listMatch) return listMatch[1];
  if (/^[a-zA-Z0-9_-]{10,}$/.test(trimmed)) return trimmed;
  return DEFAULT_DRIVE_FOLDER_ID;
}

// In-memory cache for fast response and avoiding YouTube rate limits
interface PlaylistItem {
  id: string;
  title: string;
  artist: string;
  duration: string;
  seconds: number;
  thumb: string;
  isPremiere?: boolean;
  premiereText?: string;
  startTime?: number;
}

interface PlaylistCacheEntry {
  playlistId: string;
  title: string;
  playlist: PlaylistItem[];
  lastFetchTime: number;
}

const playlistCache = new Map<string, PlaylistCacheEntry>();
const CACHE_TTL_MS = 15 * 1000; // 15 seconds cache

function fetchUrl(targetUrl: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(targetUrl);
    // Add cache busting param to avoid YouTube caching old playlist versions
    urlObj.searchParams.set("disable_polymer", "true");
    urlObj.searchParams.set("hl", "en");
    urlObj.searchParams.set("_t", Date.now().toString());

    const client = urlObj.protocol === "https:" ? https : http;
    const req = client.get(
      urlObj.toString(),
      {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
          "Accept-Language": "en-US,en;q=0.9",
          "Cache-Control": "no-cache, no-store, must-revalidate",
          "Pragma": "no-cache",
        },
      },
      (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          return fetchUrl(res.headers.location).then(resolve).catch(reject);
        }
        let data = "";
        res.on("data", (chunk) => {
          data += chunk;
        });
        res.on("end", () => resolve(data));
      }
    );
    req.on("error", reject);
    req.setTimeout(12000, () => {
      req.destroy();
      reject(new Error("Request timeout"));
    });
  });
}

function postJson(targetUrl: string, payload: any): Promise<any> {
  return new Promise((resolve, reject) => {
    const dataStr = JSON.stringify(payload);
    const urlObj = new URL(targetUrl);
    const options = {
      hostname: urlObj.hostname,
      port: urlObj.port || (urlObj.protocol === "https:" ? 443 : 80),
      path: urlObj.pathname + urlObj.search,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(dataStr),
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
        "X-YouTube-Client-Name": "1",
        "X-YouTube-Client-Version": "2.20240101.00.00",
        "Origin": "https://www.youtube.com",
      },
    };

    const req = https.request(options, (res) => {
      let body = "";
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => {
        try {
          const parsed = JSON.parse(body);
          resolve(parsed);
        } catch (e) {
          reject(e);
        }
      });
    });

    req.on("error", reject);
    req.setTimeout(12000, () => {
      req.destroy();
      reject(new Error("POST timeout"));
    });
    req.write(dataStr);
    req.end();
  });
}

function extractContinuationToken(obj: any): string | null {
  if (!obj || typeof obj !== "object") return null;
  const cir = obj.continuationItemRenderer || obj;
  const endpoint = cir.continuationEndpoint;
  if (!endpoint) return null;

  const directCmd = endpoint.continuationCommand;
  if (directCmd && directCmd.token) {
    return directCmd.token;
  }

  const execCmds = endpoint.commandExecutorCommand?.commands;
  if (Array.isArray(execCmds)) {
    for (const ec of execCmds) {
      const cc = ec.continuationCommand;
      if (cc && cc.token) {
        return cc.token;
      }
    }
  }
  return null;
}

function parseVideoRenderer(pvr: any, seenIds: Set<string>): PlaylistItem | null {
  const vid = pvr?.videoId;
  if (!vid || seenIds.has(vid)) return null;
  seenIds.add(vid);

  const title = pvr.title?.runs?.[0]?.text || pvr.title?.simpleText || "Slowed Track";
  const lengthText = pvr.lengthText?.simpleText || "";
  const lengthSec = pvr.lengthSeconds ? parseInt(pvr.lengthSeconds, 10) : 0;

  let isPremiere = false;
  let premiereText = "Upcoming";
  let startTime = 0;

  // 1. Check upcomingEventData
  if (pvr.upcomingEventData) {
    isPremiere = true;
    premiereText = pvr.upcomingEventData.upcomingEventText?.runs?.map((r: any) => r.text).join("") || "Upcoming";
    if (pvr.upcomingEventData.startTime) {
      startTime = parseInt(pvr.upcomingEventData.startTime, 10) * 1000;
    }
  }

  // 2. Check thumbnailOverlays
  if (Array.isArray(pvr.thumbnailOverlays)) {
    for (const ov of pvr.thumbnailOverlays) {
      const t = ov.thumbnailOverlayTimeStatusRenderer;
      if (t) {
        const style = (t.style || "").toUpperCase();
        const text = (t.text?.simpleText || (t.text?.runs?.[0]?.text) || "").toUpperCase();
        const accessibilityLabel = (t.text?.accessibility?.accessibilityData?.label || "").toUpperCase();
        if (
          style.includes("UPCOMING") ||
          style.includes("PREMIERE") ||
          text.includes("UPCOMING") ||
          text.includes("PREMIERE") ||
          accessibilityLabel.includes("UPCOMING") ||
          accessibilityLabel.includes("PREMIERE")
        ) {
          isPremiere = true;
          premiereText = t.text?.simpleText || t.text?.runs?.[0]?.text || premiereText || "Upcoming";
        }
      }
    }
  }

  // 3. Check badges
  if (Array.isArray(pvr.badges)) {
    for (const b of pvr.badges) {
      const label = (b.metadataBadgeRenderer?.label || "").toUpperCase();
      if (label.includes("PREMIERE") || label.includes("UPCOMING") || label.includes("LIVE")) {
        isPremiere = true;
        premiereText = b.metadataBadgeRenderer?.label || premiereText || "Upcoming";
      }
    }
  }

  // 4. Check videoInfo runs (e.g. "Premieres 09/02/26", "Live in 2 days", "Upcoming")
  if (Array.isArray(pvr.videoInfo?.runs)) {
    for (const r of pvr.videoInfo.runs) {
      const txt = (r.text || "").toUpperCase();
      if (txt.includes("PREMIERE") || txt.includes("UPCOMING") || txt.includes("LIVE IN") || txt.includes("SCHEDULED")) {
        isPremiere = true;
        premiereText = r.text || premiereText || "Upcoming";
      }
    }
  }

  // 5. Check publishedTimeText
  if (pvr.publishedTimeText?.simpleText) {
    const pubTxt = pvr.publishedTimeText.simpleText.toUpperCase();
    if (pubTxt.includes("PREMIERE") || pubTxt.includes("UPCOMING")) {
      isPremiere = true;
      premiereText = pvr.publishedTimeText.simpleText || premiereText || "Upcoming";
    }
  }

  // 6. Zero length with no duration text indicates unreleased / upcoming premiere
  if (lengthSec === 0 && !lengthText && !isPremiere) {
    isPremiere = true;
    premiereText = "Upcoming";
  }

  // 7. If duration exists and none of upcoming markers, regular track
  if (lengthSec > 0 && !pvr.upcomingEventData && !isPremiere) {
    isPremiere = false;
  }

  const artist = "Beat Badge x Slowedfy";

  let sec = lengthSec;
  if (!sec && lengthText && lengthText.includes(":")) {
    const parts = lengthText.split(":").map((p: string) => parseInt(p, 10));
    if (parts.length === 2) {
      sec = parts[0] * 60 + parts[1];
    } else if (parts.length === 3) {
      sec = parts[0] * 3600 + parts[1] * 60 + parts[2];
    }
  }

  const formattedDuration = isPremiere
    ? "PREMIERE"
    : (lengthText || (sec ? `${Math.floor(sec / 60)}:${(sec % 60).toString().padStart(2, "0")}` : "03:30"));

  return {
    id: vid,
    title,
    artist,
    duration: formattedDuration,
    seconds: sec || 240,
    thumb: `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
    isPremiere,
    premiereText: isPremiere ? (premiereText || "Upcoming") : undefined,
    startTime: startTime || undefined,
  };
}

interface ParsedPlaylistResult {
  videos: PlaylistItem[];
  title?: string;
  author?: string;
}

async function fetchFullYouTubePlaylist(html: string): Promise<ParsedPlaylistResult> {
  let ytInitialData: any = null;
  const match =
    html.match(/var ytInitialData = ({.*?});<\/script>/) ||
    html.match(/window\["ytInitialData"\] = ({.*?});/) ||
    html.match(/ytInitialData\s*=\s*({.+?});/s);

  if (match) {
    try {
      ytInitialData = JSON.parse(match[1]);
    } catch (err) {
      console.error("Failed to parse ytInitialData JSON via regex:", err);
    }
  }

  if (!ytInitialData) {
    const idx = html.indexOf("ytInitialData = ");
    if (idx !== -1) {
      const rest = html.slice(idx + "ytInitialData = ".length);
      const endScript = rest.indexOf(";</script>");
      if (endScript !== -1) {
        try {
          ytInitialData = JSON.parse(rest.slice(0, endScript));
        } catch (e) {
          console.error("Failed to parse ytInitialData JSON via slice:", e);
        }
      }
    }
  }

  if (!ytInitialData) {
    return { videos: [] };
  }

  // Extract playlist title and author
  let title = "Slowedfy Playlist";
  let author = "Slowedfy";
  try {
    const rawTitle =
      ytInitialData?.header?.playlistHeaderRenderer?.title?.simpleText ||
      ytInitialData?.header?.playlistHeaderRenderer?.title?.runs?.[0]?.text ||
      ytInitialData?.metadata?.playlistMetadataRenderer?.title;
    if (rawTitle) title = String(rawTitle).trim();

    const rawAuthor =
      ytInitialData?.header?.playlistHeaderRenderer?.ownerText?.runs?.[0]?.text ||
      ytInitialData?.metadata?.playlistMetadataRenderer?.author;
    if (rawAuthor) author = String(rawAuthor).trim();
  } catch (e) {}

  const apiKeyMatch = html.match(/"INNERTUBE_API_KEY":"([^"]+)"/);
  const apiKey = apiKeyMatch ? apiKeyMatch[1] : "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8";

  const videos: PlaylistItem[] = [];
  const seenIds = new Set<string>();
  const continuationTokens: string[] = [];

  function walk(obj: any) {
    if (!obj) return;
    if (typeof obj === "object") {
      if (obj.playlistVideoRenderer) {
        const item = parseVideoRenderer(obj.playlistVideoRenderer, seenIds);
        if (item) videos.push(item);
      }
      if (obj.continuationItemRenderer) {
        const tok = extractContinuationToken(obj.continuationItemRenderer);
        if (tok) continuationTokens.push(tok);
      }
      for (const key of Object.keys(obj)) {
        walk(obj[key]);
      }
    } else if (Array.isArray(obj)) {
      for (const item of obj) {
        walk(item);
      }
    }
  }

  walk(ytInitialData);

  // Paginate through continuations to fetch all songs beyond 100
  let loopCount = 0;
  while (continuationTokens.length > 0 && loopCount < 20) {
    loopCount++;
    const nextToken = continuationTokens.shift();
    if (!nextToken) continue;

    try {
      const browseUrl = `https://www.youtube.com/youtubei/v1/browse?key=${apiKey}`;
      const payload = {
        context: {
          client: {
            clientName: "WEB",
            clientVersion: "2.20240101.00.00",
            hl: "en",
            gl: "US",
          },
        },
        continuation: nextToken,
      };

      const cData = await postJson(browseUrl, payload);
      const actions = [
        ...(cData.onResponseReceivedActions || []),
        ...(cData.onResponseReceivedEndpoints || []),
      ];

      for (const act of actions) {
        const contItems = act.appendContinuationItemsAction?.continuationItems || [];
        for (const ci of contItems) {
          if (ci.playlistVideoRenderer) {
            const item = parseVideoRenderer(ci.playlistVideoRenderer, seenIds);
            if (item) videos.push(item);
          }
          if (ci.continuationItemRenderer) {
            const tok = extractContinuationToken(ci.continuationItemRenderer);
            if (tok) continuationTokens.push(tok);
          }
        }
      }
    } catch (err) {
      console.error("[YouTube Sync] Continuation fetch error:", err);
    }
  }

  return { videos, title, author };
}

const KNOWN_SHORTS_IDS = new Set([
  "AxIiQDuYnNY", "pnfhU5M0NxE", "dACfofdKdfY", "AiyVQGn6DT8",
  "MrBpcs3_qJE", "EfOeSZVnCyc", "z6I4vznbokI"
]);

function isShortTrack(id: string, title: string = "", xmlEntry: string = ""): boolean {
  if (KNOWN_SHORTS_IDS.has(id)) return true;
  if (xmlEntry && xmlEntry.includes("/shorts/")) return true;
  const lower = title.toLowerCase();
  if (lower.includes("#shorts") || lower.includes("#short") || lower.includes("shorts")) return true;
  return false;
}

async function fetchYouTubeRssVideos(playlistId: string): Promise<PlaylistItem[]> {
  try {
    // Only fetch the official YouTube Playlist RSS feed (never channel feed to avoid Shorts)
    const rssUrl = `https://www.youtube.com/feeds/videos.xml?playlist_id=${encodeURIComponent(playlistId)}&_t=${Date.now()}`;
    const xml = await fetchUrl(rssUrl);
    const entries = xml.match(/<entry>[\s\S]*?<\/entry>/g) || [];
    const videos: PlaylistItem[] = [];
    const seen = new Set<string>();

    for (const e of entries) {
      const vidMatch = e.match(/<yt:videoId>([^<]+)<\/yt:videoId>/);
      const vid = vidMatch ? vidMatch[1].trim() : null;
      if (!vid || seen.has(vid)) continue;

      const titleMatch = e.match(/<media:title>([^<]+)<\/media:title>/) || e.match(/<title>([^<]+)<\/title>/);
      let title = titleMatch
        ? titleMatch[1]
            .replace(/&amp;/g, "&")
            .replace(/&lt;/g, "<")
            .replace(/&gt;/g, ">")
            .replace(/&quot;/g, '"')
            .trim()
        : "Slowed Track";

      // Reject all YouTube Shorts
      if (isShortTrack(vid, title, e)) continue;

      seen.add(vid);

      const artist = "Beat Badge x Slowedfy";

      videos.push({
        id: vid,
        title,
        artist,
        duration: "03:30",
        seconds: 210,
        thumb: `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
        isPremiere: false,
      });
    }
    return videos;
  } catch (err) {
    console.warn(`[YouTube RSS] Failed to fetch RSS for ${playlistId}:`, err);
    return [];
  }
}

async function getLatestPlaylist(
  playlistId: string = DEFAULT_PLAYLIST_ID,
  forceRefresh = false
): Promise<{ playlist: PlaylistItem[]; title: string; author: string; lastFetchTime: number }> {
  const normalizedId = cleanPlaylistId(playlistId);
  const now = Date.now();

  // If requesting the Master Google Drive playlist or folder
  if (normalizedId === DEFAULT_DRIVE_FOLDER_ID || normalizedId === DEFAULT_PLAYLIST_ID || normalizedId.startsWith("194R") || !normalizedId) {
    if (forceRefresh || now - getLastSyncTime() > 10000) {
      await syncGoogleDriveFolder(DEFAULT_DRIVE_FOLDER_ID).catch(() => {});
    }
    const driveList = getCachedDrivePlaylist();
    const mapped = (driveList.length > 0 ? driveList : OFFICIAL_PLAYLIST).map((t) => ({
      ...t,
      artist: "Beat Badge x Slowedfy",
    }));
    return {
      playlist: mapped as PlaylistItem[],
      title: "Slowedfy Master Library (Beat Badge x Slowedfy)",
      author: "Slowedfy",
      lastFetchTime: getLastSyncTime(),
    };
  }

  const cached = playlistCache.get(normalizedId);

  if (!forceRefresh && cached && cached.playlist.length > 0 && now - cached.lastFetchTime < 10000) {
    return {
      playlist: cached.playlist,
      title: cached.title,
      author: "Slowedfy",
      lastFetchTime: cached.lastFetchTime,
    };
  }

  try {
    const youtubeUrl = `https://www.youtube.com/playlist?list=${normalizedId}`;
    
    // Fetch HTML scrape and RSS feed concurrently for zero-latency detection of new songs
    const [htmlResult, rssVideos] = await Promise.allSettled([
      fetchUrl(youtubeUrl).then(html => fetchFullYouTubePlaylist(html)),
      fetchYouTubeRssVideos(normalizedId)
    ]);

    const parsed = htmlResult.status === "fulfilled" ? htmlResult.value : null;
    const rss = rssVideos.status === "fulfilled" ? rssVideos.value : [];

    let combinedVideos: PlaylistItem[] = parsed?.videos ? [...parsed.videos] : [];
    let brandNewFromRssCount = 0;

    // Check if RSS feed has any brand new videos that YouTube HTML edge cache hasn't indexed yet
    if (rss.length > 0) {
      const existingIds = new Set(combinedVideos.map(v => v.id));
      const brandNewFromRss: PlaylistItem[] = [];
      for (const rv of rss) {
        if (!existingIds.has(rv.id)) {
          brandNewFromRss.push(rv);
          existingIds.add(rv.id);
        }
      }
      if (brandNewFromRss.length > 0) {
        brandNewFromRssCount = brandNewFromRss.length;
        console.log(`[YouTube Sync] Detected ${brandNewFromRss.length} brand new track(s) from YouTube RSS feed:`, brandNewFromRss.map(t => t.title));
        combinedVideos = [...brandNewFromRss, ...combinedVideos];
      }
    }

    // Strictly filter out any shorts - only full playlist songs allowed
    combinedVideos = combinedVideos.filter(v => !isShortTrack(v.id, v.title));

    // If syncing the default official playlist, guarantee all official baseline tracks are present
    if (normalizedId === DEFAULT_PLAYLIST_ID) {
      const currentIds = new Set(combinedVideos.map(v => v.id));
      const missingFromOfficial = OFFICIAL_PLAYLIST.filter(v => !currentIds.has(v.id));
      if (missingFromOfficial.length > 0) {
        // Append missing historical tracks to the tail so newly added tracks always stay at the top (Track 01)
        combinedVideos = [...combinedVideos, ...(missingFromOfficial as PlaylistItem[])];
      }
    }

    if (combinedVideos.length > 0) {
      const entry: PlaylistCacheEntry = {
        playlistId: normalizedId,
        title: parsed?.title || (rss.length > 0 ? "Slowedfy Playlist" : "Slowedfy"),
        playlist: combinedVideos,
        lastFetchTime: now,
      };
      playlistCache.set(normalizedId, entry);
      console.log(`[YouTube Sync] Synced ${combinedVideos.length} tracks for playlist ${normalizedId} ("${entry.title}") successfully at ${new Date().toISOString()}`);
      return {
        playlist: combinedVideos,
        title: entry.title,
        author: parsed?.author || "Slowedfy",
        lastFetchTime: now,
      };
    }
  } catch (error) {
    console.error(`[YouTube Sync] Failed to fetch playlist ${normalizedId} from YouTube:`, error);
  }

  if (cached && cached.playlist.length > 0) {
    return {
      playlist: cached.playlist,
      title: cached.title,
      author: "Slowedfy",
      lastFetchTime: cached.lastFetchTime,
    };
  }

  return {
    playlist: (OFFICIAL_PLAYLIST as PlaylistItem[]).map((t) => ({ ...t, artist: "Beat Badge x Slowedfy" })),
    title: "Slowedfy Master Library (Beat Badge x Slowedfy)",
    author: "Slowedfy",
    lastFetchTime: now,
  };
}

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  app.use(express.json());
  app.use(express.text({ type: "text/plain" }));

  // Global CORS & Referrer Policy Middleware for cross-browser YouTube iframe streaming
  app.use((req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Pragma, Cache-Control, Range");
    res.setHeader("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges, Content-Length");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    if (req.method === "OPTIONS") {
      return res.sendStatus(204);
    }
    next();
  });

  // Keep-alive agent pool for ultra-low latency streaming handshakes
  const streamAgentHttps = new https.Agent({ keepAlive: true, maxSockets: 64, timeout: 15000 });
  const streamAgentHttp = new http.Agent({ keepAlive: true, maxSockets: 64, timeout: 15000 });

  // Direct Audio Streaming Proxy for Google Drive audio with full HTTP Range request support & zero-delay disk caching
  app.get("/api/stream", (req, res) => {
    const fileId = req.query.id as string;
    if (!fileId || typeof fileId !== "string" || !/^[a-zA-Z0-9_-]{20,}$/.test(fileId)) {
      return res.status(400).send("Invalid file ID");
    }

    const audioCacheDir = path.join(process.cwd(), "public", "audio_cache");
    const distAudioCacheDir = path.join(process.cwd(), "dist", "audio_cache");
    if (!fs.existsSync(audioCacheDir)) {
      try { fs.mkdirSync(audioCacheDir, { recursive: true }); } catch (e) {}
    }
    const localCachePath = path.join(audioCacheDir, `${fileId}.mp3`);
    const distCachePath = path.join(distAudioCacheDir, `${fileId}.mp3`);

    const cachedFilePath = (fs.existsSync(localCachePath) && fs.statSync(localCachePath).size > 50000)
      ? localCachePath
      : ((fs.existsSync(distCachePath) && fs.statSync(distCachePath).size > 50000) ? distCachePath : null);

    if (cachedFilePath) {
      try {
        if (req.query.download === "true" || req.query.dl === "1") {
          const rawTitle = req.query.filename ? String(req.query.filename) : `${fileId}.mp3`;
          res.setHeader("Content-Disposition", `attachment; filename="${encodeURIComponent(rawTitle)}"`);
        } else {
          res.setHeader("Content-Disposition", "inline");
        }
        res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
        res.setHeader("Content-Type", "audio/mpeg");
        res.setHeader("Accept-Ranges", "bytes");
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        res.socket?.setNoDelay(true);
        return res.sendFile(cachedFilePath, { acceptRanges: true });
      } catch (e) {}
    }

    // Proactively queue background download so future plays are zero-delay from local disk
    downloadAndCacheTrackAudio(fileId).catch(() => {});

    const targetUrl = `https://drive.usercontent.google.com/download?id=${fileId}&export=download`;
    const rangeHeader = req.headers.range;

    const requestHeaders: Record<string, string> = {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      "Accept": "*/*",
      "Accept-Encoding": "identity",
    };
    if (rangeHeader) {
      requestHeaders["Range"] = rangeHeader;
    }

    let activeTmpPath: string | null = null;
    let activeFileStream: fs.WriteStream | null = null;

    const cleanupActiveStream = () => {
      if (activeFileStream) {
        try { activeFileStream.end(); } catch (e) {}
        activeFileStream = null;
      }
      if (activeTmpPath) {
        try {
          if (fs.existsSync(activeTmpPath)) fs.unlinkSync(activeTmpPath);
        } catch (e) {}
        activeTmpPath = null;
      }
    };

    req.on("close", () => {
      cleanupActiveStream();
    });

    const streamFromUrl = (currentUrl: string, redirectsRemaining = 4) => {
      const parsedUrl = new URL(currentUrl);
      const isHttps = parsedUrl.protocol === "https:";
      const transport = isHttps ? https : http;
      const agent = isHttps ? streamAgentHttps : streamAgentHttp;

      const driveReq = transport.get(currentUrl, { headers: requestHeaders, agent }, (driveRes) => {
        if (driveRes.statusCode && driveRes.statusCode >= 300 && driveRes.statusCode < 400 && driveRes.headers.location && redirectsRemaining > 0) {
          const nextUrl = new URL(driveRes.headers.location, currentUrl).href;
          driveRes.resume();
          return streamFromUrl(nextUrl, redirectsRemaining - 1);
        }

        const statusCode = driveRes.statusCode || 200;
        if (statusCode >= 400 && currentUrl.includes("drive.usercontent.google.com") && redirectsRemaining > 0) {
          driveRes.resume();
          return streamFromUrl(`https://drive.google.com/uc?export=download&id=${fileId}`, redirectsRemaining - 1);
        }

        res.status(statusCode);

        const forwardHeaders = ["content-type", "content-length", "content-range", "accept-ranges", "last-modified"];
        for (const h of forwardHeaders) {
          if (driveRes.headers[h]) {
            res.setHeader(h, driveRes.headers[h] as string);
          }
        }
        if (req.query.download === "true" || req.query.dl === "1") {
          const rawTitle = req.query.filename ? String(req.query.filename) : `${fileId}.mp3`;
          res.setHeader("Content-Disposition", `attachment; filename="${encodeURIComponent(rawTitle)}"`);
        } else {
          res.setHeader("Content-Disposition", "inline");
        }
        res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
        res.setHeader("Content-Type", "audio/mpeg");
        res.setHeader("Accept-Ranges", "bytes");
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Cache-Control", "public, max-age=86400");
        res.socket?.setNoDelay(true);

        // If stream starts from byte 0, tee to disk cache for instant future plays
        const isFromStart = !rangeHeader || rangeHeader === "bytes=0-" || rangeHeader.startsWith("bytes=0-");
        if (isFromStart && (statusCode === 200 || statusCode === 206)) {
          const tmpPath = localCachePath + ".tmp_" + Date.now();
          activeTmpPath = tmpPath;
          const fileStream = fs.createWriteStream(tmpPath);
          activeFileStream = fileStream;

          driveRes.on("data", (chunk) => {
            fileStream.write(chunk);
          });
          driveRes.on("end", () => {
            fileStream.end(() => {
              try {
                if (fs.existsSync(tmpPath) && fs.statSync(tmpPath).size > 50000) {
                  fs.renameSync(tmpPath, localCachePath);
                  if (fs.existsSync(distAudioCacheDir)) {
                    try { fs.copyFileSync(localCachePath, distCachePath); } catch (e) {}
                  }
                } else if (fs.existsSync(tmpPath)) {
                  fs.unlinkSync(tmpPath);
                }
              } catch (e) {}
              activeTmpPath = null;
              activeFileStream = null;
            });
          });
          driveRes.on("error", () => {
            cleanupActiveStream();
          });
        }

        driveRes.pipe(res);
      });

      driveReq.setTimeout(15000, () => {
        cleanupActiveStream();
        driveReq.destroy();
        if (!res.headersSent) {
          res.status(504).send("Stream Gateway Timeout");
        }
      });

      driveReq.on("error", (err) => {
        cleanupActiveStream();
        console.error(`[Stream Proxy] Error streaming file ${fileId}:`, err.message);
        if (!res.headersSent) {
          res.status(502).send("Streaming error");
        }
      });

      req.on("close", () => {
        cleanupActiveStream();
        driveReq.destroy();
      });
    };

    streamFromUrl(targetUrl);
  });

  // Dedicated /covers routes ensuring on-the-fly extraction if image not yet on disk
  app.get(["/covers/:filename", "/covers/thumbs/:filename"], async (req, res) => {
    const isThumb = req.path.includes("/thumbs/");
    const filename = req.params.filename;
    const trackId = filename.replace(/\.jpg$/i, "");

    const thumbPath = path.join(process.cwd(), "public", "covers", "thumbs", filename);
    const fullPath = path.join(process.cwd(), "public", "covers", filename);
    const distThumbPath = path.join(process.cwd(), "dist", "covers", "thumbs", filename);
    const distFullPath = path.join(process.cwd(), "dist", "covers", filename);

    const targetPath = isThumb ? thumbPath : fullPath;
    const altDistPath = isThumb ? distThumbPath : distFullPath;

    if (fs.existsSync(targetPath)) {
      res.setHeader("Content-Type", "image/jpeg");
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      return res.sendFile(targetPath);
    }
    if (fs.existsSync(altDistPath)) {
      res.setHeader("Content-Type", "image/jpeg");
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      return res.sendFile(altDistPath);
    }

    // Try extracting on the fly
    try {
      const playlist = getCachedDrivePlaylist();
      const track = playlist.find((t) => t.id === trackId);
      const extRes = await extractEmbeddedCoverForTrack(trackId, track?.title || "", track?.artist || "");
      if (extRes.success) {
        const fileToSend = isThumb ? (fs.existsSync(thumbPath) ? thumbPath : fullPath) : (fs.existsSync(fullPath) ? fullPath : thumbPath);
        if (fs.existsSync(fileToSend)) {
          res.setHeader("Content-Type", "image/jpeg");
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
          return res.sendFile(fileToSend);
        }
      }
    } catch (e) {}

    res.redirect("/assets/logo.png");
  });

  // Dedicated 1:1 Square Album Artwork API (Embedded MP3 ID3 Cover -> Local Cache -> iTunes -> Fallback)
  app.get("/api/artwork", async (req, res) => {
    const trackId = String(req.query.id || "");
    if (!trackId || !/^[a-zA-Z0-9_-]{10,}$/.test(trackId)) {
      return res.status(400).send("Invalid track ID");
    }

    const wantThumb = req.query.size === "thumb";
    const thumbPath = path.join(process.cwd(), "public", "covers", "thumbs", `${trackId}.jpg`);
    const fullPath = path.join(process.cwd(), "public", "covers", `${trackId}.jpg`);
    const distThumbPath = path.join(process.cwd(), "dist", "covers", "thumbs", `${trackId}.jpg`);
    const distFullPath = path.join(process.cwd(), "dist", "covers", `${trackId}.jpg`);

    if (wantThumb) {
      if (fs.existsSync(thumbPath)) {
        res.setHeader("Content-Type", "image/jpeg");
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        return res.sendFile(thumbPath);
      }
      if (fs.existsSync(distThumbPath)) {
        res.setHeader("Content-Type", "image/jpeg");
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        return res.sendFile(distThumbPath);
      }
    }

    if (fs.existsSync(fullPath)) {
      res.setHeader("Content-Type", "image/jpeg");
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      return res.sendFile(fullPath);
    }
    if (fs.existsSync(distFullPath)) {
      res.setHeader("Content-Type", "image/jpeg");
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      return res.sendFile(distFullPath);
    }

    if (fs.existsSync(thumbPath)) {
      res.setHeader("Content-Type", "image/jpeg");
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      return res.sendFile(thumbPath);
    }

    // Dynamic extraction if not already cached
    try {
      const playlist = getCachedDrivePlaylist();
      const track = playlist.find((t) => t.id === trackId);
      const queryTitle = typeof req.query.title === "string" ? req.query.title : "";
      const queryArtist = typeof req.query.artist === "string" ? req.query.artist : "";
      const titleToUse = queryTitle || track?.title || "";
      const artistToUse = queryArtist || track?.artist || "";
      const extRes = await extractEmbeddedCoverForTrack(trackId, titleToUse, artistToUse);
      if (extRes.success) {
        const fileToSend = wantThumb && fs.existsSync(thumbPath) ? thumbPath : (fs.existsSync(fullPath) ? fullPath : thumbPath);
        if (fs.existsSync(fileToSend)) {
          res.setHeader("Content-Type", "image/jpeg");
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
          return res.sendFile(fileToSend);
        }
      }
    } catch (e) {}

    // Fallback: Check track thumb
    const playlist = getCachedDrivePlaylist();
    const track = playlist.find((t) => t.id === trackId);
    if (track && track.thumb && track.thumb.startsWith("http")) {
      return res.redirect(track.thumb);
    }

    res.redirect("/assets/logo.png");
  });

  // API Routes
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok", timestamp: Date.now() });
  });

  app.get("/api/playlist", async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");

      const playlistId = cleanPlaylistId(String(req.query.id || req.query.url || req.query.list || ""));
      const force = req.query.refresh === "true";
      const result = await getLatestPlaylist(playlistId, force);
      const summary = getLastSyncSummary();
      res.json({
        success: true,
        playlistId,
        title: result.title,
        author: result.author,
        count: result.playlist.length,
        lastSync: result.lastFetchTime,
        playlist: result.playlist,
        summary,
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || "Failed to fetch playlist",
      });
    }
  });

  app.all(["/api/playlist/sync", "/api/playlist/publish"], async (req, res) => {
    try {
      const isPublish = req.path.includes("publish");
      const playlistId = cleanPlaylistId(String(req.body?.playlistId || req.body?.url || req.query.id || ""));
      const force = req.body?.force !== false;
      const result = await getLatestPlaylist(playlistId, force);
      const summary = getLastSyncSummary();
      
      // If publishing, ensure disk caches in both public and dist are fully written
      if (isPublish) {
        try {
          const cachePath = path.join(process.cwd(), "public", "drive_playlist_cache.json");
          fs.writeFileSync(cachePath, JSON.stringify(result.playlist, null, 2));
          const distCachePath = path.join(process.cwd(), "dist", "drive_playlist_cache.json");
          if (fs.existsSync(path.join(process.cwd(), "dist"))) {
            fs.writeFileSync(distCachePath, JSON.stringify(result.playlist, null, 2));
          }
        } catch (e) {}
      }

      res.json({
        success: true,
        published: isPublish,
        playlistId,
        title: result.title,
        author: result.author,
        count: result.playlist.length,
        lastSync: result.lastFetchTime,
        newestSong: result.playlist[0] || null,
        playlist: result.playlist,
        summary,
        syncedAt: new Date().toISOString(),
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || "Failed to sync playlist",
      });
    }
  });

  app.get("/api/sync/summary", (req, res) => {
    res.json({
      success: true,
      summary: getLastSyncSummary(),
    });
  });

  app.get("/api/playlist/presets", (req, res) => {
    res.json({
      success: true,
      presets: [
        {
          id: DEFAULT_DRIVE_FOLDER_ID,
          title: "Slowedfy Master Library (Beat Badge x Slowedfy)",
          genre: "Slowed + Reverb Google Drive Master Audio",
          isDefault: true,
          badge: "Drive Master",
        },
        {
          id: "PLkCaFs485nRqjo-8WlwgELRmZZP1dc5HS",
          title: "Slowedfy Classic Collection",
          genre: "Slowed + Reverb Bollywood & Lo-Fi",
          badge: "Classic",
        },
        {
          id: "PL4fGSI1pDJn6jXS_PEoNEDWnII3799n2X",
          title: "Top Bollywood Lo-Fi / Slowed",
          genre: "Indian Lo-Fi & Chill Vibes",
          badge: "Lo-Fi",
        },
        {
          id: "PLofht4PTcKYnaH8w5gkDC264ozXt1hm6b",
          title: "Lofi Girl - Synthwave Beats",
          genre: "Synthwave / Chillwave",
          badge: "Chill",
        },
        {
          id: "PLozUcUwZkXmKj6Q8qQ22_i-0g5Y4uU_gM",
          title: "Midnight Dream Lo-Fi",
          genre: "Midnight Ambient & Study",
          badge: "Midnight",
        }
      ]
    });
  });

  function parseAnalyticsBody(rawBody: any): Record<string, any> {
    if (!rawBody) return {};
    if (typeof rawBody === "string") {
      try {
        return JSON.parse(rawBody);
      } catch {
        return {};
      }
    }
    return typeof rawBody === "object" ? rawBody : {};
  }

  // Analytics Endpoints: Total Unique Website Visitors & Real-Time Active Users
  app.post("/api/analytics/heartbeat", async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      const body = parseAnalyticsBody(req.body);
      const visitorId = String(body.visitorId || "").trim();
      const sessionId = String(body.sessionId || "").trim();

      if (!isValidAnalyticsId(visitorId)) {
        return res.status(400).json({ success: false, verified: false, unavailable: false, error: "Invalid visitor ID" });
      }

      const stats = await recordHeartbeat(visitorId, sessionId);
      if (!stats.verified) {
        return res.status(503).json({
          success: false,
          verified: false,
          unavailable: true,
          websiteVisitors: null,
          activeUsers: null,
          updatedAt: stats.updatedAt,
        });
      }

      res.json({
        success: true,
        verified: true,
        unavailable: false,
        websiteVisitors: stats.websiteVisitors,
        activeUsers: stats.activeUsers,
        isNewVisitor: stats.isNewVisitor,
        updatedAt: stats.updatedAt,
      });

      if (stats.isNewVisitor || stats.activeCountChanged) {
        broadcastAnalyticsUpdate();
      }
    } catch (err: any) {
      res.status(500).json({ success: false, verified: false, unavailable: true, error: err.message });
    }
  });

  app.post("/api/analytics/leave", async (req, res) => {
    try {
      const body = parseAnalyticsBody(req.body);
      const sessionId = String(body.sessionId || "").trim();
      const result = await recordSessionLeave(sessionId);
      res.json({ success: result.verified, verified: result.verified, activeUsers: result.activeUsers });
      if (result.changed) {
        broadcastAnalyticsUpdate();
      }
    } catch (err: any) {
      res.status(500).json({ success: false, verified: false, unavailable: true, error: err.message });
    }
  });

  app.get("/api/analytics/stats", async (_req, res) => {
    try {
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      const stats = await getAnalyticsStats();
      if (!stats.verified) {
        return res.status(stats.unavailable ? 503 : 200).json({
          success: false,
          ...stats,
        });
      }
      res.json({
        success: true,
        ...stats,
      });
    } catch (err: any) {
      res.status(500).json({ success: false, verified: false, unavailable: true, error: err.message });
    }
  });

  // Server-Sent Events (SSE) subscribers for real-time Drive sync & Analytics
  const sseClients = new Set<express.Response>();

  function broadcastPlaylistUpdate(latestPlaylist: PlaylistItem[], totalNew = 0, totalUpdated = 0) {
    if (sseClients.size === 0) return;
    const payload = JSON.stringify({
      type: "playlist:updated",
      count: latestPlaylist.length,
      newCount: totalNew,
      updatedCount: totalUpdated,
      lastSync: getLastSyncTime(),
      playlist: latestPlaylist,
    });

    for (const client of sseClients) {
      try {
        client.write(`event: update\ndata: ${payload}\n\n`);
      } catch (e) {
        sseClients.delete(client);
      }
    }
  }

  function broadcastAnalyticsUpdate() {
    if (sseClients.size === 0) return;
    const stats = getCachedAnalyticsStatsSync();
    const payload = JSON.stringify({
      type: "analytics:updated",
      ...stats,
    });
    for (const client of sseClients) {
      try {
        client.write(`event: analytics\ndata: ${payload}\n\n`);
      } catch (e) {
        sseClients.delete(client);
      }
    }
  }

  // Broadcast immediately when background session expiry, Firestore snapshot, or SSE grace cleanup updates counts
  registerAnalyticsChangeListener(() => {
    broadcastAnalyticsUpdate();
  });

  // Hook up driveSync listener to SSE broadcaster
  registerSyncUpdateListener((playlist, totalNew, totalUpdated) => {
    broadcastPlaylistUpdate(playlist as PlaylistItem[], totalNew, totalUpdated);
  });

  // Real-Time Server-Sent Events (SSE) for instant Drive sync & Analytics
  app.get("/api/playlist/events", async (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    const sessionId = typeof req.query.sessionId === "string" ? req.query.sessionId.trim() : "";
    const visitorId = typeof req.query.visitorId === "string" ? req.query.visitorId.trim() : "";

    let closed = false;
    const client = res;
    sseClients.add(client);

    // Send initial playlist state immediately
    const currentList = getCachedDrivePlaylist();
    const initPayload = JSON.stringify({
      count: currentList.length,
      lastSync: getLastSyncTime(),
      playlist: currentList,
    });
    client.write(`event: init\ndata: ${initPayload}\n\n`);

    // Keep connection alive with heartbeat and real-time analytics sync every 10s
    const heartbeat = setInterval(() => {
      try {
        if (sessionId) {
          touchSseSession(sessionId);
        }
        client.write(": ping\n\n");
        const stats = getCachedAnalyticsStatsSync();
        client.write(`event: analytics\ndata: ${JSON.stringify({ type: "analytics:updated", ...stats })}\n\n`);
      } catch (e) {
        clearInterval(heartbeat);
        sseClients.delete(client);
        if (sessionId) unregisterSseSession(sessionId);
      }
    }, 10000);

    req.on("close", () => {
      closed = true;
      clearInterval(heartbeat);
      sseClients.delete(client);
      if (sessionId) {
        unregisterSseSession(sessionId);
      }
    });

    // Link SSE connection to active Firestore session presence & send initial verified analytics state
    const sseChangedCounts = await registerSseSession(sessionId, visitorId);
    if (closed) {
      if (sessionId) unregisterSseSession(sessionId);
      return;
    }

    const currentStats = await getAnalyticsStats();
    if (!closed) {
      client.write(`event: analytics\ndata: ${JSON.stringify({ type: "analytics:init", ...currentStats })}\n\n`);
      if (sseChangedCounts) {
        broadcastAnalyticsUpdate();
      }
    }
  });

  // Continuous real-time Drive sync poll:
  // Fast-checks Drive folder every 5 seconds for instant new upload detection
  let isDriveSyncing = false;
  let syncCycle = 0;
  const pollDrive = async () => {
    if (isDriveSyncing) return;
    isDriveSyncing = true;
    try {
      syncCycle++;
      // Every 30 seconds (every 6th cycle) or on startup, perform full scan; otherwise fast check
      if (syncCycle % 6 === 1) {
        await syncGoogleDriveFolder(DEFAULT_DRIVE_FOLDER_ID);
      } else {
        await fastCheckNewDriveUploads();
      }
    } catch (e) {
      console.warn("[Background Sync Error]:", e);
    } finally {
      isDriveSyncing = false;
    }
  };

  // Clean any leftover orphaned tmp files on startup
  try {
    const audioCacheDir = path.join(process.cwd(), "public", "audio_cache");
    if (fs.existsSync(audioCacheDir)) {
      const files = fs.readdirSync(audioCacheDir);
      for (const f of files) {
        if (f.includes(".tmp_")) {
          try { fs.unlinkSync(path.join(audioCacheDir, f)); } catch (e) {}
        }
      }
    }
  } catch (e) {}

  // Googlebot & YouTube crawler explicit routes for favicon and robots.txt
  app.get("/favicon.ico", (_req, res) => {
    res.setHeader("Content-Type", "image/x-icon");
    res.setHeader("Cache-Control", "public, max-age=86400, stale-while-revalidate=604800");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.sendFile(path.join(process.cwd(), "public", "favicon.ico"));
  });

  app.get("/robots.txt", (_req, res) => {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.sendFile(path.join(process.cwd(), "public", "robots.txt"));
  });

  // Manifest route with correct content-type
  app.get(["/manifest.json", "/manifest.webmanifest"], (_req, res) => {
    res.setHeader("Content-Type", "application/manifest+json");
    res.sendFile(path.join(process.cwd(), "public", "manifest.json"));
  });

  // Service Worker explicit route with proper headers (registered before express.static so no-cache applies)
  app.get("/sw.js", (_req, res) => {
    res.setHeader("Service-Worker-Allowed", "/");
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    const swPath = path.join(process.cwd(), "public", "sw.js");
    res.sendFile(swPath);
  });

  // Serve static public assets (icons, logo, covers, etc.)
  app.use(express.static(path.join(process.cwd(), "public")));

  // Dynamic origin resolver so WhatsApp, Facebook, Instagram, Twitter/X scrapers receive absolute preview URLs
  const getHtmlWithDynamicOrigin = (req: express.Request, rawHtml: string): string => {
    const forwardedProto = req.headers["x-forwarded-proto"];
    const proto = typeof forwardedProto === "string" ? forwardedProto.split(",")[0].trim() : (req.secure ? "https" : "https");
    const host = req.get("host") || "slowedfy.com";
    const origin = `${proto}://${host}`;
    return rawHtml
      .replace(/https:\/\/slowedfy\.com\//g, `${origin}/`)
      .replace(/https:\/\/slowedfy\.com/g, origin);
  };

  // Vite middleware for development (with HMR disabled per environment guidelines)
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, allowedHosts: true },
      appType: "custom",
    });
    app.use(vite.middlewares);

    app.get("*", async (req, res, next) => {
      if (req.path.startsWith("/api/") || path.extname(req.path)) {
        return next();
      }
      try {
        const templatePath = path.join(process.cwd(), "index.html");
        let template = fs.readFileSync(templatePath, "utf-8");
        template = await vite.transformIndexHtml(req.originalUrl, template);
        const finalHtml = getHtmlWithDynamicOrigin(req, template);
        res.status(200).set({
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
          "Pragma": "no-cache",
          "Expires": "0",
        }).send(finalHtml);
      } catch (e: any) {
        vite.ssrFixStacktrace(e);
        next(e);
      }
    });
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath, { index: false }));
    app.get("*", (req, res, next) => {
      if (req.path.startsWith("/api/") || path.extname(req.path)) {
        return next();
      }
      try {
        const distIndexPath = path.join(distPath, "index.html");
        let template = fs.readFileSync(distIndexPath, "utf-8");
        const finalHtml = getHtmlWithDynamicOrigin(req, template);
        res.status(200).set({
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
          "Pragma": "no-cache",
          "Expires": "0",
        }).send(finalHtml);
      } catch (e) {
        next(e);
      }
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Slowedfy Server running on http://0.0.0.0:${PORT}`);
    // Start background Drive sync asynchronously after server is ready
    setTimeout(() => {
      pollDrive();
      setInterval(pollDrive, 60000);
    }, 3000);
  });
}

startServer();
