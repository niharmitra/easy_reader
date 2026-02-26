// TODO: Before production use: replace OPFS with a shared storage backend (e.g. S3/GCS for
// audio files, Redis/DynamoDB for the manifest). Add quota monitoring, LRU eviction, and a
// cache-clear UI. OPFS is browser-local, unshared, and opaque to users.

import { ScriptAnnotation } from '../types';

const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const CACHE_DIR = 'audio-cache';
const MANIFEST_FILE = 'manifest.json';

interface ManifestEntry {
  filename: string;
  created: number;
  ttl: number;
}

interface Manifest {
  version: 1;
  entries: Record<string, ManifestEntry>;
}

class AudioCache {
  private manifest: Manifest = { version: 1, entries: {} };
  private initPromise: Promise<void> | null = null;
  private manifestWriteQueue: Promise<void> = Promise.resolve();
  private cacheDir: FileSystemDirectoryHandle | null = null;

  async buildCacheKey(
    text: string,
    annotations: ScriptAnnotation[],
    ttsProvider: 'gemini' | 'chirp',
    isAdvancedParsing: boolean
  ): Promise<string> {
    const cleanAnnotations = annotations.map(({ type, value, position }) => ({
      type,
      value,
      position,
    }));

    const input = JSON.stringify({
      text,
      annotations: cleanAnnotations,
      ttsProvider,
      isAdvancedParsing,
    });

    const encoder = new TextEncoder();
    const data = encoder.encode(input);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    const hashHex = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');

    return hashHex;
  }

  async get(cacheKey: string): Promise<string | null> {
    try {
      await this.ensureInit();

      const entry = this.manifest.entries[cacheKey];
      if (!entry) return null;

      const now = Date.now();
      if (now - entry.created > entry.ttl) {
        await this.deleteEntry(cacheKey);
        return null;
      }

      const file = await this.cacheDir!.getFileHandle(entry.filename);
      const arrayBuffer = await (await file.getFile()).arrayBuffer();
      const blob = new Blob([arrayBuffer], { type: 'audio/wav' });
      const url = URL.createObjectURL(blob);

      console.log(`[AudioCache] Cache hit: ${cacheKey.substring(0, 8)}`);
      return url;
    } catch (error) {
      console.warn(`[AudioCache] get() error:`, error);
      return null;
    }
  }

  async set(cacheKey: string, wavBlob: Blob): Promise<void> {
    try {
      await this.ensureInit();

      const filename = `${cacheKey}.wav`;
      const file = await this.cacheDir!.getFileHandle(filename, { create: true });
      const writable = await file.createWritable();
      await writable.write(wavBlob);
      await writable.close();

      this.manifest.entries[cacheKey] = {
        filename,
        created: Date.now(),
        ttl: CACHE_TTL_MS,
      };

      await this.saveManifest();

      console.log(`[AudioCache] Cache set: ${cacheKey.substring(0, 8)}`);
    } catch (error) {
      console.warn(`[AudioCache] set() error:`, error);
    }
  }

  private async ensureInit(): Promise<void> {
    if (this.initPromise) return this.initPromise;

    this.initPromise = this.init().catch(error => {
      console.warn(`[AudioCache] init() failed:`, error);
      this.initPromise = null;
    });

    return this.initPromise;
  }

  private async init(): Promise<void> {
    if (!navigator?.storage?.getDirectory) {
      console.warn('[AudioCache] OPFS not available (non-localhost or jsdom)');
      return;
    }

    const root = await navigator.storage.getDirectory();
    this.cacheDir = await root.getDirectoryHandle(CACHE_DIR, { create: true });

    await this.loadManifest();
    await this.sweepExpired();
  }

  private async loadManifest(): Promise<void> {
    try {
      const file = await this.cacheDir!.getFileHandle(MANIFEST_FILE);
      const text = await (await file.getFile()).text();
      this.manifest = JSON.parse(text) as Manifest;
    } catch {
      // File doesn't exist or parse failed; start fresh
      this.manifest = { version: 1, entries: {} };
    }
  }

  private async saveManifest(): Promise<void> {
    this.manifestWriteQueue = this.manifestWriteQueue.then(async () => {
      try {
        const file = await this.cacheDir!.getFileHandle(MANIFEST_FILE, { create: true });
        const writable = await file.createWritable();
        await writable.write(JSON.stringify(this.manifest));
        await writable.close();
      } catch (error) {
        console.warn(`[AudioCache] saveManifest() error:`, error);
      }
    });

    return this.manifestWriteQueue;
  }

  private async sweepExpired(): Promise<void> {
    try {
      const now = Date.now();
      const expired = Object.entries(this.manifest.entries)
        .filter(([, entry]) => now - entry.created > entry.ttl)
        .map(([key]) => key);

      await Promise.all(
        expired.map(key => this.deleteEntry(key))
      );

      if (expired.length > 0) {
        await this.saveManifest();
        console.log(`[AudioCache] Swept ${expired.length} expired entries`);
      }
    } catch (error) {
      console.warn(`[AudioCache] sweepExpired() error:`, error);
    }
  }

  private async deleteEntry(key: string): Promise<void> {
    try {
      const entry = this.manifest.entries[key];
      if (entry) {
        await this.cacheDir!.removeEntry(entry.filename).catch(() => {
          // File might not exist; ignore
        });
        delete this.manifest.entries[key];
      }
    } catch (error) {
      console.warn(`[AudioCache] deleteEntry() error:`, error);
    }
  }
}

export const audioCache = new AudioCache();
