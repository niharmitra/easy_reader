import { GoogleGenAI, Type } from "@google/genai";
import { ScriptLine, Script, ScriptAnnotation } from "../types";
import { buildWavBlob } from "../utils/audio";
import { audioCache } from "./audioCache";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY || "" });

// Persistent rate limiting state
let globalBackoffDelay = 0;
const MIN_BACKOFF = 0;
const MAX_BACKOFF = 15000;
const PARSE_DELAY_MS = 5000;
const RETRY_JITTER_MS = 500;

export async function parseScript(text: string, isAdvanced: boolean = false): Promise<Script> {
  const prompt = isAdvanced 
    ? `Parse the following script into a structured JSON format. 
    Identify the title of the scene if possible.
    Extract every line of dialogue, identifying the character speaking and the text of the line.
    PRESERVE ALL FORMATTING using Markdown (e.g., *italics*, **bold**, ellipses ...) exactly as it appears in the text.
    
    Also, extract any "director guidance" or stage directions associated with each line.
    For each line, suggest "annotations" based on the guidance. 
    - If there is a pause or beat, add a 'pause' annotation (e.g., value: "0.5s").
    - Determine if the annotation should be 'before' the line, 'after' the line, or 'inline' (if it happens in the middle of the text).
    - ONLY include 'pause' and 'tone' annotations. DO NOT include physical actions.

    COMPRESSED FORMAT:
    1. List all unique characters in a 'characters' array.
    2. For each line, use the index of the character from the 'characters' array (0-based) as 'c'.
    3. Use 't' for text, 'g' for guidance, and 'a' for annotations.

    EXAMPLE OUTPUT FORMAT:
    {
      "title": "The Big Reveal",
      "characters": ["JOE", "JANE"],
      "lines": [
        {
          "c": 0,
          "t": "I can't believe it's *you*.",
          "g": "(whispering, long pause)",
          "a": [
            { "type": "tone", "value": "whispered", "position": "inline" },
            { "type": "pause", "value": "1.5s", "position": "before" }
          ]
        }
      ]
    }
    
    Script text:
    ${text}`
    : `Parse the following script into a COMPRESSED JSON format.
    1. Identify the title.
    2. List all unique characters in a 'characters' array.
    3. For each line of dialogue, use the index of the character from the 'characters' array (0-based) as 'c'.
    4. Omit all stage directions, guidance, and annotations.
    5. Preserve dialogue formatting (italics, bold).

    COMPRESSED FORMAT EXAMPLE:
    {
      "title": "The Big Reveal",
      "characters": ["JOE", "JANE"],
      "lines": [
        { "c": 0, "t": "I can't believe it's *you*." },
        { "c": 1, "t": "Believe it." }
      ]
    }

    Script text:
    ${text}`;

  console.log(`[Gemini Parser] Analyzing script (${isAdvanced ? 'Advanced' : 'Basic'} mode)...`);

  const response = await ai.models.generateContent({
    model: "gemini-3-flash-preview",
    contents: prompt,
    config: {
      responseMimeType: "application/json",
      responseSchema: isAdvanced ? {
        type: Type.OBJECT,
        properties: {
          title: { type: Type.STRING },
          characters: {
            type: Type.ARRAY,
            items: { type: Type.STRING }
          },
          lines: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                c: { type: Type.INTEGER, description: "Index of character in characters array" },
                t: { type: Type.STRING, description: "Dialogue text" },
                g: { type: Type.STRING, description: "Only include if stage directions exist for this line" },
                a: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      type: { type: Type.STRING, enum: ["pause", "tone"] },
                      value: { type: Type.STRING },
                      position: { type: Type.STRING, enum: ["before", "after", "inline"] }
                    },
                    required: ["type", "value", "position"]
                  },
                  description: "Only include if relevant pauses or tones are needed"
                }
              },
              required: ["c", "t"]
            }
          }
        },
        required: ["title", "lines", "characters"]
      } : {
        type: Type.OBJECT,
        properties: {
          title: { type: Type.STRING },
          characters: {
            type: Type.ARRAY,
            items: { type: Type.STRING }
          },
          lines: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                c: { type: Type.INTEGER, description: "Index of character in characters array" },
                t: { type: Type.STRING, description: "Dialogue text" }
              },
              required: ["c", "t"]
            }
          }
        },
        required: ["title", "lines", "characters"]
      }
    }
  });

  console.log(`[Gemini Parser] Success. Received ${response.text?.length || 0} bytes.`);

  let result;
  const rawText = response.text || "";
  
  try {
    const cleanedText = rawText.replace(/^```json\n?/, '').replace(/\n?```$/, '').trim();
    result = JSON.parse(cleanedText || "{}");
  } catch (e) {
    console.error("JSON Parse Error:", e);
    const candidate = response.candidates?.[0];
    if (candidate?.finishReason === 'MAX_TOKENS') {
      throw new Error("The script is too long for the AI to process in one go. Please try uploading a shorter section (e.g., one scene at a time).");
    }
    throw new Error("The AI response was interrupted or malformed. This often happens with very long scripts. Try a shorter excerpt.");
  }

  const characters = result.characters || [];
  
  return {
    title: result.title || "Untitled Scene",
    characters: characters,
    lines: (result.lines || []).map((l: any, i: number) => {
      const character = characters[l.c];
      const text = l.t;
      
      return {
        id: `line-${i}`,
        character: character || "Unknown",
        text: text || "",
        isUser: false,
        guidance: l.g || "",
        annotations: (l.a || []).map((a: any, j: number) => ({
          id: `ann-${i}-${j}`,
          ...a
        }))
      };
    })
  };
}

/**
 * Extracts a server-suggested retry delay from a Gemini API rate-limit error.
 *
 * When the API returns a 429, it may include a RetryInfo detail with a
 * `retryDelay` field (e.g. "36s" or "36.257s"). This function parses the
 * error's JSON message, locates that hint, and converts it to milliseconds
 * plus a 1-second safety buffer. Returns null if no hint is present so
 * callers can fall back to their own backoff strategy.
 */
export function parseRetryDelay(error: unknown): number | null {
  try {
    const message = (error as any)?.message;
    if (!message) return null;
    const parsed = JSON.parse(message);
    const details: any[] = parsed?.error?.details;
    if (!Array.isArray(details)) return null;
    const retryInfo = details.find(
      (d) => d?.['@type'] === 'type.googleapis.com/google.rpc.RetryInfo'
    );
    if (!retryInfo?.retryDelay) return null;
    // retryDelay is a duration string like "36s" or "36.257660603s"
    const match = String(retryInfo.retryDelay).match(/^(\d+(?:\.\d+)?)s$/);
    if (!match) return null;
    return Math.ceil(parseFloat(match[1]) * 1000) + 1000; // +1s buffer
  } catch {
    return null;
  }
}

async function fetchAudioWithRetry(prompt: string, isPro: boolean, retries: number = 5, signal?: AbortSignal): Promise<string> {
  let currentAttemptDelay = isPro ? 0 : globalBackoffDelay;

  for (let i = 0; i < retries; i++) {
    if (signal?.aborted) throw new Error("Canceled");
    try {
      // Apply current backoff
      if (currentAttemptDelay > 0) {
        await new Promise<void>((resolve, reject) => {
          const id = setTimeout(resolve, currentAttemptDelay + Math.random() * RETRY_JITTER_MS);
          signal?.addEventListener('abort', () => { clearTimeout(id); reject(new Error("Canceled")); }, { once: true });
        });
      }

      console.log(`[Gemini TTS] Requesting audio (Attempt ${i + 1}/${retries}):`, {
        prompt,
        isPro,
        backoff: currentAttemptDelay
      });

      const response = await ai.models.generateContent({
        model: "gemini-2.5-flash-preview-tts",
        contents: [{ parts: [{ text: prompt }] }],
        config: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: 'Charon' },
            },
          },
        },
      }).catch(err => {
        // Catch SDK-level promise rejections early
        if (err.message?.includes("Canceled") || err.name === "AbortError") {
          console.warn("[Gemini TTS] Request was canceled.");
          throw new Error("Canceled");
        }
        throw err;
      });

      const base64Audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
      if (base64Audio) {
        console.log(`[Gemini TTS] Success (Attempt ${i + 1})`);
        // Success: slowly decrease global backoff if not in Pro mode
        if (!isPro) {
          globalBackoffDelay = Math.max(MIN_BACKOFF, globalBackoffDelay - 200);
        }
        return base64Audio;
      }

      const reason = response.candidates?.[0]?.finishReason;
      console.warn(`[Gemini TTS] No audio in response. Reason: ${reason}`);
      
      if (reason === 'OTHER' && i < retries - 1) {
        currentAttemptDelay = Math.max(1000, currentAttemptDelay * 2);
        continue;
      }

      if (reason === 'SAFETY' || reason === 'RECITATION') {
        throw new Error(`Content blocked by safety filters: ${reason}`);
      }
      
      throw new Error(`Empty response from model: ${reason || 'Unknown'}`);
    } catch (error: any) {
      if (error.message === "Canceled") {
        throw error; // Re-throw to be handled by the caller (isMounted check)
      }

      const isRateLimit = error.message?.includes("429") || error.message?.includes("quota");
      const isTransient = isRateLimit || error.message?.includes("OTHER");
      
      if (isTransient && i < retries - 1) {
        // Prefer server-suggested delay over exponential backoff
        const suggestedDelay = parseRetryDelay(error);
        if (suggestedDelay !== null) {
          currentAttemptDelay = suggestedDelay;
          if (!isPro) globalBackoffDelay = suggestedDelay;
        } else {
          if (!isPro) {
            globalBackoffDelay = Math.min(MAX_BACKOFF, Math.max(2000, globalBackoffDelay * 2));
            currentAttemptDelay = globalBackoffDelay;
          } else {
            currentAttemptDelay = Math.max(1000, currentAttemptDelay * 2 || 1000);
          }
        }
        
        console.warn(`[Gemini TTS] Transient error hit (${error.message}), retrying with ${currentAttemptDelay}ms delay... (Attempt ${i + 1}/${retries})`);
        continue;
      }
      throw error;
    }
  }
  throw new Error("Failed to generate audio after multiple attempts due to rate limits.");
}

async function fetchChirpAudio(text: string, retries: number = 3, signal?: AbortSignal): Promise<string> {
  for (let i = 0; i < retries; i++) {
    if (signal?.aborted) throw new Error("Canceled");
    try {
      console.log(`[Chirp TTS] Requesting audio (Attempt ${i + 1}/${retries})`);

      const response = await fetch(
        `https://texttospeech.googleapis.com/v1/text:synthesize?key=${process.env.CHIRP_API_KEY}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            input: { text },
            voice: { languageCode: 'en-US', name: 'en-US-Chirp3-HD-Achernar' },
            audioConfig: { audioEncoding: 'LINEAR16', sampleRateHertz: 24000 },
          }),
          signal,
        }
      );

      if (response.status === 429 && i < retries - 1) {
        const delay = Math.pow(2, i) * 1000;
        console.warn(`[Chirp TTS] Rate limited, retrying in ${delay}ms...`);
        await new Promise<void>((resolve, reject) => {
          const id = setTimeout(resolve, delay);
          signal?.addEventListener('abort', () => { clearTimeout(id); reject(new Error("Canceled")); }, { once: true });
        });
        continue;
      }

      if (!response.ok) {
        throw new Error(`Chirp TTS API error: ${response.status} ${response.statusText}`);
      }

      const data = await response.json();
      if (!data.audioContent) {
        throw new Error('No audioContent in Chirp TTS response');
      }

      console.log(`[Chirp TTS] Success (Attempt ${i + 1})`);
      return data.audioContent as string;
    } catch (error: any) {
      if (error.message === "Canceled" || error.name === "AbortError") throw new Error("Canceled");
      if (i === retries - 1) throw error;
      console.warn(`[Chirp TTS] Error on attempt ${i + 1}:`, error.message);
    }
  }
  throw new Error('Failed to generate audio via Chirp TTS after multiple attempts.');
}

export async function generateAudio(
  text: string,
  annotations: ScriptAnnotation[],
  isPro: boolean = false,
  ttsProvider: 'gemini' | 'chirp' = 'chirp',
  isAdvancedParsing: boolean = false,
  signal?: AbortSignal
): Promise<{ url: string; fromCache: boolean }> {
  // Strip markdown for TTS
  const cleanText = text.replace(/[*_~`]/g, '').trim();

  // Cache key uses cleanText (after markdown strip)
  // Annotations: exclude id field (UUID, non-deterministic across re-parses)
  const cacheKey = await audioCache.buildCacheKey(cleanText, annotations, ttsProvider, isAdvancedParsing);

  try {
    const cached = await audioCache.get(cacheKey);
    if (cached) {
      console.log(`[generateAudio] Cache hit for "${cleanText.substring(0, 40)}..." — skipping API call`);
      return { url: cached, fromCache: true };
    }
    console.log(`[generateAudio] Cache miss for "${cleanText.substring(0, 40)}..." — calling ${ttsProvider} API`);

    let base64Audio: string;

    if (ttsProvider === 'chirp') {
      // Google Cloud Chirp 3 HD TTS
      base64Audio = await fetchChirpAudio(cleanText, 3, signal);
    } else {
      // Gemini TTS path
      const useAdvanced = isPro && isAdvancedParsing;
      let prompt: string;

      if (useAdvanced) {
        // Advanced: tone + pause annotations
        const pauseText = annotations
          .filter(a => a.type === 'pause')
          .map(a => `[Pause for ${a.value}]`)
          .join(' ');

        const toneText = annotations
          .filter(a => a.type === 'tone')
          .map(a => `[Tone: ${a.value}]`)
          .join(' ');

        prompt = [
          "Say in a high-fidelity, natural voice.",
          toneText ? `Apply this subtle tone: ${toneText}.` : "",
          pauseText ? `Incorporate these pauses: ${pauseText}.` : "",
          `Text to speak: ${cleanText}`
        ].filter(Boolean).join(" ");
      } else {
        // Minimal prompt: neutral delivery
        prompt = 'Use a deadpan objective delivery: "' + cleanText + '"';
      }

      console.log(`[Gemini TTS] Using ${useAdvanced ? 'advanced' : 'minimal'} prompt`);
      base64Audio = await fetchAudioWithRetry(prompt, isPro, 5, signal);
    }

    const wavBlob = buildWavBlob(base64Audio, 24000);
    await audioCache.set(cacheKey, wavBlob);
    return { url: URL.createObjectURL(wavBlob), fromCache: false };
  } catch (error: any) {
    console.error("Audio generation error:", error);
    if (error.message?.includes("429") || error.message?.includes("quota")) {
      throw new Error("Rate limit exceeded. The API is busy, please wait a few seconds and try again.");
    }
    throw error;
  }
}
