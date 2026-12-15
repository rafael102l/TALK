import { Injectable, Logger } from "@nestjs/common";
import { LANGUAGES, canonicalSpeech, isLanguageCode, speechBase, speechLocale, speechPrompt } from "@talk/shared";
import { extname } from "path";
import { readFile } from "fs/promises";

// gemini-1.5-flash and gemini-2.0-flash return 404. Pro is slower. 2.5-flash is the fast live model; thinking is off.
const GEMINI_HEAR_MODELS = ["gemini-2.5-flash"];
/** Hear and translate with Flash, not Pro. Lite is only the backup if Flash 404s. */
const GEMINI_LIVE_MODELS = ["gemini-3.5-flash-lite", "gemini-2.5-flash"];
/** One spoken sentence. The cap stops the reply; the model does not fill it. */
const LIVE_STT_TOKENS = 384;
const LIVE_TRANSLATION_TOKENS = 192;
const LIVE_HEAR =
  "VERBATIM TRANSCRIPTION ONLY. Write every spoken word exactly as heard, in the original language and script. Do not paraphrase, summarize, or replace any phrase with a synonym or a 'more natural' sentence. Example: if the speaker says «מה המצב אח שלי איך אתה מרגיש», you MUST write exactly that — never «מה אתה עושה עכשיו אח שלי» or any other rewrite. Do not filter out valid speech. Do not add, infer, repair, or complete any word that was not spoken. If the audio is cut off, unclear, or only noise, return an empty string. Never invent stock phrases such as I love you, אני אוהב אותך, thank you for watching, or how can I help you.";

const WHISPER_VERBATIM_PROMPT =
  "Exact verbatim transcript of the speaker's words only. Do not paraphrase. Do not replace idioms. Hebrew example lock: «מה המצב» stays «מה המצב»; «איך אתה מרגיש» stays «איך אתה מרגיש»; never rewrite into «מה אתה עושה».";
const STOCK_EXTRA =
  /i love you|love you|אני אוהב אותך|אני אוהבת אותך|thank you for watching|thanks for watching|please subscribe|how can i help|נעים להכיר/i;
const LIVE_LITERAL =
  "Translate the whole utterance as one sentence in the target language's natural syntax, not word by word. CRITICAL: Do NOT sanitize, soften, rephrase, tone down, or 'improve' the user's speech. If the user is rude, aggressive, or grammatically raw, the translation MUST reflect that exact same tone, rudeness, and intent in the target language. Carry slang, insults, idioms, and profanity as the closest natural equivalent. Do NOT replace one greeting with a different greeting (e.g. «what's up / how are you feeling» must NOT become «what are you doing now»). Do NOT add polite intro words (e.g., 'Tell me', 'Please') if they were not explicitly spoken. Do NOT drop any insult, slang, or emphasis. Do NOT complete a cut-off sentence.";
const LIVE_ONLY =
  "Translate the EXACT meaning and attitude of the utterance. Match the structure and raw intent without editing. If the source says 'מה אתה רוצה אתה דפוק אתה' and the target is English, translate to 'What do you want, you're crazy/dumb' — not a polite rewrite such as 'Tell me what you want'. Do the same in the requested target language. Translate ONLY the exact words in the transcript — never swap them for a different sentence with a similar vibe. If that transcript is cut off, unclear, or only noise, return an empty string. Do NOT complete, repair, or extend it. Do NOT answer questions, simplify, explain, or invent sentences that were not in the input.";
const LIVE_SAFETY = [
  "HARM_CATEGORY_HATE_SPEECH",
  "HARM_CATEGORY_HARASSMENT",
  "HARM_CATEGORY_SEXUALLY_EXPLICIT",
  "HARM_CATEGORY_DANGEROUS_CONTENT",
].map((category) => ({ category, threshold: "BLOCK_NONE" }));
const LANG_LIST = LANGUAGES.map((language) => language.code).join(", ");

/** Gemini 3.x returns 400 INVALID_ARGUMENT for thinkingBudget. Gemini 2.5 uses thinkingBudget: 0. */
export function geminiThinkingConfig(model: string): Record<string, unknown> | undefined {
  if (model.includes("2.5")) return { thinkingBudget: 0 };
  if (model.includes("gemini-3")) return { thinkingLevel: "minimal" };
  return undefined;
}

const HEBREW = /[\u0590-\u05FF]/;
const ARABIC = /[\u0600-\u06FF]/;
const CYRILLIC = /[\u0400-\u04FF]/;
const CJK = /[\u3040-\u30FF\u4E00-\u9FFF]/;
const HANGUL = /[\uAC00-\uD7AF]/;
const DEVANAGARI = /[\u0900-\u097F]/;
const THAI = /[\u0E00-\u0E7F]/;
const GREEK = /[\u0370-\u03FF]/;
const GEORGIAN = /[\u10A0-\u10FF]/;
const ETHIOPIC = /[\u1200-\u137F]/;
const BENGALI = /[\u0980-\u09FF]/;
const TAMIL = /[\u0B80-\u0BFF]/;
const JUNK =
  /thank you for watching|thanks for watching|thanks for listening|subscribe|subtitle by|www\.|https?:\/\/|transcribe the complete|spoken sentence|walkie-talkie|תעתיק את המשפט|החזיקו את המיקרופון|hold the mic/i;
const HALLUCINATION =
  /^(thank you( very much)?|thanks( for (watching|listening))?|bye|goodbye|the end|you|subtitles?|captions?|how can i help( you)?( today)?|i love you|\[?(music|applause|silence|blank_audio)\]?|music|silence|applause|תודה( רבה)?( לך)?|כתוביות( כתוביות)?|נעים להכיר|אני אוהב(ת)? אותך|شكرا( جزيلا)?)$/i;

/** Accidental tap. A real spoken walkie is longer. */
export const MIN_WALKIE_MS = 400;

export function tooShortWalkie(durationMs?: number | null) {
  const ms = Number(durationMs);
  return Number.isFinite(ms) && ms > 0 && ms < MIN_WALKIE_MS;
}

export type SttResult = { text: string; lang: string };

@Injectable()
export class SttService {
  private readonly logger = new Logger(SttService.name);
  private readonly deadGemini = new Set<string>();

  async transcribe(filePath: string, language = ""): Promise<string> {
    const audio = await readFile(filePath);
    const result = await this.transcribeBytes(
      audio,
      language,
      mimeOf(filePath),
      extname(filePath).replace(".", "") || "m4a",
    );
    return result.text;
  }

  async transcribeBytes(
    audio: Buffer,
    hintLang = "",
    mime: string,
    ext = "m4a",
    names: string[] = [],
    opts?: { allowWhisper?: boolean },
  ): Promise<SttResult> {
    const started = Date.now();
    const hint = normLang(hintLang);
    // Gemini hears the recording first and names the spoken language. OpenAI only if that fails.
    let raw = await this.viaGemini(audio, mime, ext, hint);
    let engine = raw.text ? "gemini" : "";
    let text = usableSpeech(raw.text);
    if (!text && opts?.allowWhisper !== false) {
      // Always pass the speaker profile language — empty lang makes Whisper paraphrase more.
      raw = await this.viaOpenAi(audio, ext, mime, 20000, hint);
      engine = raw.text ? "openai" : "none";
      text = usableSpeech(raw.text);
    }
    let lang = text ? spokenLang(text, raw.lang || hint, hint) : "";

    if (engine !== "gemini" && text && hint && !matchesLang(text, hint)) {
      const retry = await this.viaOpenAi(audio, ext, mime, 20000, hint);
      const retryText = usableSpeech(retry.text);
      if (
        retryText &&
        (matchesLang(retryText, hint) || (hint === "en" && looksLikeEnglish(retryText)))
      ) {
        text = retryText;
        lang = spokenLang(retryText, retry.lang || hint, hint);
      }
    }

    this.logger.log(
      `STT ${engine || "none"} ${Date.now() - started}ms lang=${lang || "?"} hint=${hint || "-"} "${clip(text)}"`,
    );
    void names;
    return { text, lang };
  }

  /** Hear the clip once in the speaker's language. No translation on this call. */
  async hearClip(
    audio: Buffer,
    mime = "audio/wav",
    ext = "wav",
    sourceLang = "",
    durationMs?: number,
  ): Promise<{ stt: string; raw: string; started: number }> {
    const started = Date.now();
    const key = process.env.GEMINI_API_KEY;
    const empty = { stt: "", raw: "", started };
    if (!key || !audio.length) return empty;
    if (tooShortWalkie(durationMs)) {
      this.logger.log(`LOG [TRACE] STT skip short ${durationMs}ms`);
      return empty;
    }
    const code = normLang(sourceLang);
    const tag = code ? speechTag(code) : "";
    if (!code || !tag) {
      this.logger.warn("LOG [TRACE] STT language missing");
      return empty;
    }
    const isWav = audio.length >= 12 && audio.toString("ascii", 0, 4) === "RIFF";
    const givenMs = Number(durationMs);
    const seconds = isWav
      ? wavSeconds(audio)
      : Number.isFinite(givenMs) && givenMs > 0
        ? givenMs / 1000
        : 0;
    if (isWav && seconds * 1000 > 0 && seconds * 1000 < MIN_WALKIE_MS) {
      this.logger.log(`LOG [TRACE] STT skip short wav ${seconds.toFixed(2)}s`);
      return empty;
    }
    const hear = hearInstruction(code, tag);
    this.logger.log(`LOG [TRACE] Raw Audio Length: ${wavSeconds(audio).toFixed(2)} sec`);
    this.logger.log(`LOG [TRACE] Audio format: ${describeWav(audio)}`);
    this.logger.log(`LOG [TRACE] STT language: ${tag}`);
    const [heard, whisper] = await Promise.all([
      this.geminiLive(
        key,
        hear,
        [
          { text: hear },
          { inline_data: { mime_type: geminiAudioMime(mime, ext), data: audio.toString("base64") } },
        ],
        LIVE_STT_TOKENS,
      ),
      this.viaOpenAi(audio, ext, mime, 10000, code).catch(() => ({ text: "", lang: "" })),
    ]);
    const spoken = usableSpeech(
      pickFaithfulTranscript(
        liveSpeech(heard.text),
        liveSpeech(usableSpeech(whisper.text)),
        seconds,
      ),
    );
    this.logger.log(`LOG [PERF] STT duration: ${Date.now() - started} ms`);
    this.logger.log(`LOG [STT] Transcribed text: ${JSON.stringify(spoken || heard.raw)}`);
    this.logger.log(`LOG [TRACE] STT Output: ${JSON.stringify(spoken || heard.raw)}`);
    if (!spoken) {
      this.logger.log(`LOG [TRACE] Gemini Output: ""`);
      this.logger.log(`LOG [TRANSLATION] Translated text: ""`);
      this.logger.log(`LOG [PERF] Gemini Translation duration: 0 ms`);
      return { stt: "", raw: heard.raw, started };
    }
    return { stt: spoken, raw: heard.raw || spoken, started };
  }

  /** Translate one transcript. The audio is not sent again. */
  async translateHeard(
    stt: string,
    targetLang: string,
    speakerGender: "male" | "female" | "child" = "male",
  ): Promise<{ text: string; raw: string }> {
    const key = process.env.GEMINI_API_KEY;
    const spoken = liveSpeech(stt);
    if (!key || !spoken) return { text: "", raw: "" };
    const grammatical = speakerGender === "female" || speakerGender === "child" ? "female" : "male";
    const extra = (src: string, out: string) => {
      const clean = (out || "").replace(/\s+/g, " ").trim();
      if (!clean) return false;
      const count = (line: string) =>
        line.split(/[.!?…؟。！？]+/u).map((part) => part.trim()).filter(Boolean).length || (line.trim() ? 1 : 0);
      if (count(clean) > count(src)) return true;
      if (STOCK_EXTRA.test(clean) && !STOCK_EXTRA.test(src)) return true;
      const srcWords = src.split(/\s+/).filter(Boolean).length;
      const outWords = clean.split(/\s+/).filter(Boolean).length;
      return outWords > srcWords + 2 && outWords > Math.ceil(srcWords * 1.5);
    };
    const instruction = [
      LIVE_ONLY,
      LIVE_LITERAL,
      `Target language: ${langName(targetLang)}.`,
      grammatical === "female"
        ? "Use feminine grammar (לשון נקבה) only where the source requires it."
        : "Use masculine grammar (לשון זכר) only where the source requires it.",
      "Do not paraphrase into a different sentence. Same words, same meaning, nothing invented.",
      "Return only the translation.",
    ].join(" ");
    this.logger.log(`LOG [TRANSLATION] gender=${grammatical}`);
    const translationStarted = Date.now();
    let translated = await this.geminiLive(key, instruction, [{ text: spoken }], LIVE_TRANSLATION_TOKENS);
    if (extra(spoken, translated.text)) {
      this.logger.warn(`LOG [TRANSLATION] extra words retry ${JSON.stringify(translated.raw)}`);
      translated = await this.geminiLive(
        key,
        `${instruction} Previous output changed or added meaning. Translate again using only the source words.`,
        [{ text: spoken }],
        80,
      );
    }
    const text = extra(spoken, translated.text) ? "" : translated.text;
    if (!text && translated.text) this.logger.warn(`LOG [TRANSLATION] extra words dropped ${JSON.stringify(translated.raw)}`);
    this.logger.log(`LOG [PERF] Gemini Translation duration: ${Date.now() - translationStarted} ms`);
    this.logger.log(`LOG [TRACE] Gemini Output: ${JSON.stringify(translated.raw)}`);
    this.logger.log(`LOG [TRANSLATION] Translated text: ${JSON.stringify(text || translated.raw)}`);
    return { text, raw: translated.raw };
  }

  private async geminiLive(
    key: string,
    system: string,
    parts: Array<{ text: string } | { inline_data: { mime_type: string; data: string } }>,
    maxOutputTokens = LIVE_TRANSLATION_TOKENS,
  ): Promise<{ model: string; text: string; raw: string }> {
    for (const model of GEMINI_LIVE_MODELS) {
      if (this.deadGemini.has(model)) continue;
      try {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: AbortSignal.timeout(12000),
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: system }] },
              contents: [{ role: "user", parts }],
              safetySettings: LIVE_SAFETY,
              generationConfig: {
                temperature: 0,
                maxOutputTokens,
                ...(geminiThinkingConfig(model) ? { thinkingConfig: geminiThinkingConfig(model) } : {}),
              },
            }),
          },
        );
        if (!res.ok) {
          const errText = await res.text().catch(() => "");
          let message = "";
          try {
            message = String((JSON.parse(errText) as { error?: { message?: string } }).error?.message || "");
          } catch {
            message = errText.slice(0, 180);
          }
          this.logger.warn(`Gemini live ${model} failed: ${res.status} ${message.slice(0, 180)}`);
          if (res.status === 404) this.deadGemini.add(model);
          continue;
        }
        const data = (await res.json()) as {
          candidates?: { finishReason?: string; content?: { parts?: { text?: string }[] } }[];
          promptFeedback?: { blockReason?: string };
        };
        const finish = data.candidates?.[0]?.finishReason || "";
        const blocked = data.promptFeedback?.blockReason || "";
        if (blocked || (finish && finish !== "STOP")) {
          this.logger.warn(`Gemini live ${model} finish=${finish || "-"} block=${blocked || "-"}`);
        }
        const raw =
          data.candidates?.[0]?.content?.parts
            ?.map((part) => part.text || "")
            .join("")
            .trim() ?? "";
        const text = onlyTranslation(raw);
        if (text) return { model, text, raw };
        this.logger.log(`Gemini live empty ${model} ${JSON.stringify(raw)}`);
      } catch (error) {
        this.logger.warn(`Gemini live ${model} error: ${(error as Error).message}`);
      }
    }
    return { model: "", text: "", raw: "" };
  }

  private async viaGemini(audio: Buffer, mime: string, ext: string, hintLang = ""): Promise<SttResult> {
    const key = process.env.GEMINI_API_KEY;
    if (!key || !audio.length) return { text: "", lang: "" };
    const audioMime = geminiAudioMime(mime, ext);
    const hint = normLang(hintLang);
    const hintName = hint ? langName(hint) : "";
    const prompt = [
      "You are a VERBATIM speech-to-text engine for walkie-talkie / chat voice.",
      "Listen to the recording and write ONLY the words that were spoken — exact wording, exact order.",
      "FORBIDDEN: paraphrasing, summarizing, 'cleaning up', or replacing a phrase with a synonym.",
      "Hebrew lock: «מה המצב אח שלי איך אתה מרגיש» must stay that sentence — never «מה אתה עושה עכשיו אח שלי».",
      "Transcribe the COMPLETE utterance — do not cut words or stop mid-sentence.",
      "Keep the original language and its usual script. Do not translate.",
      "Do not add greetings, explanations, or words that were not said.",
      "If nobody spoke — silence, noise, music, animals, breath, or only a groan — text must be an empty string.",
      hintName ? `Speaker language hint: ${hintName} (${hint}). Prefer this language's script.` : "",
      `language must be exactly one of: ${LANG_LIST}.`,
      'Return only JSON: {"text":"...","language":"xx"}',
    ]
      .filter(Boolean)
      .join(" ");
    const models = GEMINI_HEAR_MODELS.filter((model) => !this.deadGemini.has(model));
    for (const model of models) {
      try {
        const generationConfig: Record<string, unknown> = {
          temperature: 0,
          // Enough room for a full walkie sentence (Hebrew/Arabic tokens are dense).
          maxOutputTokens: 2048,
          responseMimeType: "application/json",
        };
        // Gemini 2.5 thinking tokens share the output budget — disable or transcripts truncate.
        const thinkingConfig = geminiThinkingConfig(model);
        if (thinkingConfig) generationConfig.thinkingConfig = thinkingConfig;
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: AbortSignal.timeout(15000),
            body: JSON.stringify({
              contents: [
                {
                  role: "user",
                  parts: [
                    { text: prompt },
                    { inline_data: { mime_type: audioMime, data: audio.toString("base64") } },
                  ],
                },
              ],
              generationConfig,
            }),
          },
        );
        if (!res.ok) {
          this.logger.warn(`Gemini hear ${model} failed: ${res.status}`);
          if (res.status === 404) this.deadGemini.add(model);
          continue;
        }
        const data = (await res.json()) as {
          candidates?: {
            finishReason?: string;
            content?: { parts?: { text?: string }[] };
          }[];
        };
        const candidate = data.candidates?.[0];
        const finish = String(candidate?.finishReason || "").toUpperCase();
        const raw =
          candidate?.content?.parts
            ?.map((part) => part.text || "")
            .join("")
            .trim() ?? "";
        // Token-budget cuts produce mid-word / mid-sentence transcripts — skip them.
        if (finish === "MAX_TOKENS") {
          this.logger.warn(`Gemini hear ${model} truncated (MAX_TOKENS) — retry next`);
          continue;
        }
        const heard = parseHeard(raw);
        if (heard.text) return heard;
      } catch (error) {
        this.logger.warn(`Gemini hear ${model} error: ${(error as Error).message}`);
      }
    }
    return { text: "", lang: "" };
  }

  private async viaOpenAi(
    audio: Buffer,
    ext: string,
    mime: string,
    timeoutMs = 6000,
    language = "",
  ): Promise<SttResult> {
    const key = process.env.OPENAI_API_KEY;
    if (!key) return { text: "", lang: "" };
    try {
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(audio)], { type: mime }), `speech.${ext || "m4a"}`);
      form.append("model", "whisper-1");
      form.append("temperature", "0");
      form.append("response_format", "verbose_json");
      if (language) form.append("language", language);
      // Bias Whisper toward verbatim output instead of polite paraphrase.
      form.append("prompt", WHISPER_VERBATIM_PROMPT);
      const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}` },
        body: form,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        this.logger.warn(`OpenAI STT failed: ${res.status}`);
        return { text: "", lang: "" };
      }
      const data = (await res.json()) as { text?: string; language?: string };
      return { text: data.text?.trim() ?? "", lang: normLang(data.language || "") };
    } catch (error) {
      this.logger.warn(`OpenAI STT error: ${(error as Error).message}`);
      return { text: "", lang: "" };
    }
  }
}

export function collapseRepeats(text: string) {
  let t = text.replace(/\s+/g, " ").trim();
  if (!t) return t;
  // ooooo / אההההה → oo / אהה (keep a short natural filler, drop runaway stretch)
  t = t.replace(/(\p{L})\1{3,}/gu, "$1$1");
  // "ah ah ah ah" / "אהה אהה אהה"
  t = t.replace(/(\p{L}{1,12})(?:[,\s]+\1){2,}/gu, "$1");
  // "word-word-word"
  t = t.replace(/(\p{L}+)(?:[-\s]+\1){2,}/gu, "$1");
  t = t.replace(/(\S+)(?:\s+\1){2,}/g, "$1");

  let words = t.split(/\s+/).filter(Boolean);
  // Whole utterance is the same 1–4 word phrase repeated (oh la la × N)
  for (let size = 1; size <= Math.min(4, Math.floor(words.length / 2)); size++) {
    const unit = words.slice(0, size).join(" ");
    if (unit.length < 2) continue;
    let repeats = 1;
    let pos = size;
    while (
      pos + size <= words.length &&
      words.slice(pos, pos + size).join(" ").toLowerCase() === unit.toLowerCase()
    ) {
      repeats += 1;
      pos += size;
    }
    if (repeats >= 3 && pos >= words.length - (words.length % size)) {
      const rest = words.slice(pos);
      words = [...unit.split(/\s+/), ...rest];
      t = words.join(" ");
      break;
    }
  }

  for (let n = 3; n <= 4; n++) {
    if (words.length < n * 2 || words.length % n !== 0) continue;
    const size = words.length / n;
    const unit = words.slice(0, size).join(" ");
    if (unit.length < 3) continue;
    const copies = Array.from({ length: n }, (_, i) => words.slice(i * size, (i + 1) * size).join(" "));
    if (copies.every((piece) => piece.toLowerCase() === unit.toLowerCase())) return unit;
  }
  return t;
}

const FILLER_TOKEN =
  /^(uh+|um+|ah+|oh+|er+|hm+|hmm+|mm+|mhm+|ooh+|ahh+|אה+|אמ+|או+|המ+|אהה+|אממ+|הו+|la+|huh+|eh+)$/i;

export function isHallucination(text: string) {
  const t = text.replace(/\s+/g, " ").trim();
  if (!t) return true;
  if (JUNK.test(t)) return true;
  const bare = t
    .replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, "")
    .replace(/[.!?,"'\u05F3]+/g, "")
    .trim();
  if (HALLUCINATION.test(bare)) return true;
  if (/^(.)\1{7,}$/u.test(bare.replace(/\s+/g, ""))) return true;
  return /^(\S+)(?:\s+\1){2,}$/u.test(bare) && bare.length <= 24;
}

export function isStutterGarbage(text: string) {
  const t = (text || "").replace(/\s+/g, " ").trim();
  if (!t) return false;
  const compact = t.replace(/[\s,.-]+/g, "");
  // Long vowel/letter run with almost no real words: oooooo, אהההההה
  if (compact.length >= 6 && /^(.)\1+$/u.test(compact)) return true;
  if (/^(\S{1,8})(?:[-\s]+\1){3,}$/iu.test(t)) return true;
  if (/^(\S{1,12}\s+\S{1,12})(?:[,\s]+\1){2,}$/iu.test(t)) return true;
  if (/^(\S{1,10}\s+\S{1,10}\s+\S{1,10})(?:[,\s]+\1){2,}$/iu.test(t)) return true;
  const tokens = t.split(/[-\s,]+/).filter(Boolean);
  if (tokens.length >= 5) {
    const first = tokens[0].toLowerCase();
    const same = tokens.filter((token) => token.toLowerCase() === first).length;
    if (same / tokens.length >= 0.7) return true;
  }
  if (tokens.length >= 4) {
    const fillers = tokens.filter((token) => FILLER_TOKEN.test(token)).length;
    if (fillers / tokens.length >= 0.85) return true;
  }
  // "oh la la" / "la la la" loops
  if (tokens.length >= 6) {
    const norm = tokens.map((token) => token.toLowerCase());
    const unitSize = norm.length % 3 === 0 ? 3 : norm.length % 2 === 0 ? 2 : 0;
    if (unitSize) {
      const unit = norm.slice(0, unitSize).join(" ");
      let ok = true;
      for (let i = 0; i < norm.length; i += unitSize) {
        if (norm.slice(i, i + unitSize).join(" ") !== unit) {
          ok = false;
          break;
        }
      }
      if (ok && FILLER_TOKEN.test(norm[0])) return true;
      if (ok && /^(oh|la|da|na|ha|אה|הו|לא)$/i.test(norm[0])) return true;
    }
  }
  return false;
}

function isGibberishLatin(text: string) {
  const t = (text || "").trim();
  if (!t || HEBREW.test(t) || ARABIC.test(t) || CYRILLIC.test(t)) return false;
  if (!/[A-Za-zÀ-ÿ]/u.test(t)) return false;
  if (isStutterGarbage(t)) return true;
  if (/([A-Za-z]{2,8}[-\s][A-Za-z]{2,8})(?:[,\s]+\1){1,}/i.test(t)) return true;
  return false;
}

/**
 * Typed / spoken junk that must NOT be force-translated (AAAAAA, APJFPOIJFJDFP, …).
 * Callers should pass the raw string through unchanged instead of asking the LLM.
 */
export function isMeaninglessGibberish(text: string) {
  const t = (text || "").replace(/\s+/g, " ").trim();
  if (!t) return false;
  if (isStutterGarbage(t)) return true;
  // ???  !!!  $#@  — nothing to translate. A mark must stay that mark.
  if (!/\p{L}/u.test(t)) return true;

  const compact = t
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .replace(/\s+/g, "");
  const letters = t.replace(/[^\p{L}]/gu, "");
  // Held key: ממממ, חחחחח, aaaa. Two-letter giggle with no spaces: חעחעחע, hahaha.
  if (letters.length >= 2 && /^(.)\1+$/u.test(letters)) return true;
  if (!/\s/.test(t) && letters.length >= 4 && letters.length % 2 === 0) {
    const unit = letters.slice(0, 2);
    if (unit[0] !== unit[1] && unit.repeat(letters.length / 2) === letters) return true;
  }
  if (compact.length < 3) return false;
  // Pure repetition: AAAAAA / 111111 / שששששש
  if (/^(.)\1+$/u.test(compact)) return true;
  // Short token repeated as the whole message: "ha ha ha ha"
  if (/^(\p{L}{1,8})(?:\s+\1){3,}$/u.test(t)) return true;

  // Latin keyboard-smash / random letter salad (no real words).
  if (/^[A-Za-zÀ-ÿ0-9\s.'\-]+$/u.test(t) && compact.length >= 6) {
    const lower = compact.toLowerCase();
    const vowels = (lower.match(/[aeiouy]/g) || []).length;
    const vowelRatio = vowels / lower.length;
    const unique = new Set(lower).size;
    const uniqueRatio = unique / lower.length;
    // All consonants / almost no vowels: APJFPOIJFJDFP
    if (vowelRatio <= 0.18 && lower.length >= 8) return true;
    // Single long smash token with high alphabet diversity
    const words = t.split(/\s+/).filter(Boolean);
    if (words.length === 1 && lower.length >= 8 && uniqueRatio >= 0.5 && vowelRatio < 0.38) return true;
    // No common English function/content word and looks random
    if (
      words.length <= 2 &&
      lower.length >= 10 &&
      uniqueRatio >= 0.45 &&
      vowelRatio < 0.42 &&
      !/\b(the|and|you|are|is|to|for|my|me|hi|hey|ok|yes|no|love|good|what|how|please|thanks|hello)\b/i.test(t)
    ) {
      return true;
    }
    if (isGibberishLatin(t)) return true;
  }

  // Hebrew letter-salad: long string, almost no spaces, high unique letter density
  if (HEBREW.test(t) && !/[A-Za-z]/.test(t)) {
    const heb = compact.replace(/[^\u0590-\u05FF]/g, "");
    if (heb.length >= 10) {
      const unique = new Set(heb).size;
      if (unique / heb.length >= 0.55 && !/\s/.test(t.trim()) && t.split(/\s+/).length === 1) return true;
    }
  }

  return false;
}

/** Model invented a refusal / "I didn't understand" instead of translating. */
export function isTranslatorRefusal(text: string) {
  const t = (text || "").replace(/\s+/g, " ").trim();
  if (!t) return false;
  if (
    /^(?:sorry|i'?m sorry|i am sorry|i (?:do not|don't|cannot|can't) understand|i (?:cannot|can't|am unable to) translate|as an ai|unable to translate|please (?:provide|clarify|rephrase)|could you (?:clarify|rephrase)|i didn't understand|i do not understand)/i.test(
      t,
    )
  ) {
    return true;
  }
  if (
    /^(?:מצטער|אני מצטער|אני לא (?:יכול|מצליח)|לא הבנתי|לא ניתן לתרגם|אנא (?:ספק|נסח)|לא מצליח לתרגם)/.test(t)
  ) {
    return true;
  }
  if (/לא הבנתי את ההודעה|didn't understand (your|the) message|cannot make sense of|nonsensical|gibberish/i.test(t)) {
    return true;
  }
  return false;
}

export function usableSpeech(text: string) {
  const raw = (text || "").trim();
  if (!raw || isStutterGarbage(raw)) return "";
  const clean = collapseRepeats(raw);
  if (!clean || isHallucination(clean) || isStutterGarbage(clean)) return "";
  // After collapse, if only fillers remain — drop (don't TTS ahh-ahh forever)
  const tokens = clean.split(/[\s,.-]+/).filter(Boolean);
  if (tokens.length && tokens.every((token) => FILLER_TOKEN.test(token))) return "";
  if (tokens.length === 1 && /^([aeiouyאהו])\1+$/iu.test(tokens[0])) return "";
  return clean;
}

/**
 * Silence / noise often makes STT invent full sentences ("airport", "subscribe", …).
 * When the clip is short and the transcript is long, treat it as non-speech.
 */
export function looksLikeSilenceHallucination(text: string, durationMs?: number | null) {
  const clean = usableSpeech(text);
  if (!clean) return true;
  if (isHallucination(clean) || isStutterGarbage(clean) || STOCK_EXTRA.test(clean)) return true;
  const ms = Number(durationMs);
  if (!Number.isFinite(ms) || ms <= 0) return false;
  const words = clean.split(/\s+/).filter(Boolean).length;
  if (ms < 1500 && (words >= 6 || clean.length >= 36)) return true;
  if (ms < 2500 && words >= 10) return true;
  if (ms < 4000 && words >= 18) return true;
  return false;
}

const LATIN_LANG = new Set([
  "en",
  "es",
  "fr",
  "pt",
  "de",
  "it",
  "nl",
  "pl",
  "tr",
  "sv",
  "da",
  "no",
  "fi",
  "ro",
  "hu",
  "cs",
  "id",
  "vi",
  "ms",
  "tl",
  "hr",
  "sk",
  "sw",
]);

export function spokenLang(text: string, whisperLang = "", fallback = "") {
  const heard = isLanguageCode(normLang(whisperLang)) ? normLang(whisperLang) : "";
  const profile = isLanguageCode(normLang(fallback)) ? normLang(fallback) : "";
  if (isStutterGarbage(text) || isGibberishLatin(text)) return profile || heard;

  const he = (text.match(/[\u0590-\u05FF]/g) || []).length;
  const ar = (text.match(/[\u0600-\u06FF]/g) || []).length;
  const cyr = (text.match(/[\u0400-\u04FF]/g) || []).length;
  const kana = (text.match(/[\u3040-\u30FF]/g) || []).length;
  const han = (text.match(/[\u4E00-\u9FFF]/g) || []).length;
  const hangul = (text.match(/[\uAC00-\uD7AF]/g) || []).length;
  const deva = (text.match(/[\u0900-\u097F]/g) || []).length;
  const bengali = (text.match(/[\u0980-\u09FF]/g) || []).length;
  const tamil = (text.match(/[\u0B80-\u0BFF]/g) || []).length;
  const thai = (text.match(/[\u0E00-\u0E7F]/g) || []).length;
  const georgian = (text.match(/[\u10A0-\u10FF]/g) || []).length;
  const amharic = (text.match(/[\u1200-\u137F]/g) || []).length;
  const greek = (text.match(/[\u0370-\u03FF]/g) || []).length;
  const latin = (text.match(/[A-Za-zÀ-ÿ]/g) || []).length;

  if (georgian > 0) return "ka";
  if (amharic > 0) return "am";
  if (thai > 0) return "th";
  if (bengali > 0) return "bn";
  if (tamil > 0) return "ta";
  if (deva > 0) return "hi";
  if (greek > 0 && latin < 6) return "el";
  if (hangul > 0) return "ko";

  // Mixed Hebrew + English is common in walkie — don't let 2 Hebrew words
  // mark a whole English sentence as "he" (that skipped translation to Hebrew listeners).
  if (he > 0 && latin >= 6) {
    if (looksLikeEnglish(text) || heard === "en" || (profile === "en" && latin >= he)) {
      return "en";
    }
    if (heard === "he" && he > latin) return "he";
    if (profile === "he" && he > latin) return "he";
    return latin >= he ? "en" : "he";
  }

  if (he > 0 && latin < 6) return "he";
  if (ar > 0 && latin < 6) {
    if (heard === "ar" || heard === "fa" || heard === "ur") return heard;
    return "ar";
  }
  if (cyr > latin && cyr > 0) {
    if (heard === "ru" || heard === "uk" || heard === "bg") return heard;
    return "ru";
  }
  if (kana > 0) return "ja";
  if (han > 0) {
    if (heard === "ja" || heard === "zh") return heard;
    return "zh";
  }

  if (heard && LATIN_LANG.has(heard)) return heard;
  if (latin > 0 && profile && LATIN_LANG.has(profile)) return profile;
  if (heard) return heard;
  if (latin > 0) return "en";
  return detectLang(text) || profile || heard;
}

function langName(code: string) {
  return speechPrompt(code) || LANGUAGES.find((language) => language.code === normLang(code))?.nameEn || code || "the listener's language";
}

export function speechTag(code: string) {
  const locale = speechLocale(code);
  if (locale) return locale;
  const tags: Record<string, string> = {
    he: "he-IL",
    en: "en-US",
    ar: "ar-SA",
    ru: "ru-RU",
    hi: "hi-IN",
    fr: "fr-FR",
    es: "es-ES",
    de: "de-DE",
    pt: "pt-BR",
    it: "it-IT",
    tr: "tr-TR",
    uk: "uk-UA",
    zh: "zh-CN",
    ja: "ja-JP",
    ko: "ko-KR",
    pl: "pl-PL",
    nl: "nl-NL",
    id: "id-ID",
    sv: "sv-SE",
    da: "da-DK",
    no: "nb-NO",
    fi: "fi-FI",
    el: "el-GR",
    cs: "cs-CZ",
    ro: "ro-RO",
    hu: "hu-HU",
    vi: "vi-VN",
    th: "th-TH",
    ms: "ms-MY",
    tl: "fil-PH",
    bg: "bg-BG",
    hr: "hr-HR",
    sk: "sk-SK",
    bn: "bn-IN",
    ta: "ta-IN",
    fa: "fa-IR",
    ur: "ur-PK",
    sw: "sw-KE",
    ka: "ka-GE",
    am: "am-ET",
  };
  return tags[speechBase(code) || code] || tags[code] || code;
}

function stockHits(text: string) {
  return [...(text || "").matchAll(new RegExp(STOCK_EXTRA.source, "gi"))].map((row) => row[0].toLowerCase());
}

function tooManyWords(text: string, seconds: number) {
  const n = (text || "").split(/\s+/).filter(Boolean).length;
  if (!(seconds > 0) || n <= 3) return false;
  return n > Math.ceil(seconds * 3.5) + 1;
}

function pickFaithfulTranscript(gemini: string, whisper: string, seconds = 0) {
  const g = usableSpeech(stripStock((gemini || "").replace(/\s+/g, " ").trim()));
  const w = usableSpeech(stripStock((whisper || "").replace(/\s+/g, " ").trim()));
  if (w && tooManyWords(w, seconds)) {
    // Whisper padded — keep Gemini if it looks sane.
    if (g && !tooManyWords(g, seconds)) return g;
    return "";
  }
  if (!g && !w) return "";
  // One engine on a short/silent clip is almost always invented.
  if (!g) return seconds > 0 && seconds < 0.8 ? "" : w;
  if (!w) return seconds > 0 && seconds < 0.8 ? "" : g;
  const overlap = textOverlap(g, w);
  // Two very different inventions — refuse rather than guess.
  if (overlap < 0.35) return "";
  const extraGemini = stockHits(g).some((hit) => !stockHits(w).includes(hit));
  if (extraGemini) return w;
  const gw = g.split(/\s+/).filter(Boolean).length;
  const ww = w.split(/\s+/).filter(Boolean).length;
  // Whisper often rewrites Hebrew/Arabic greetings into a different sentence.
  // Prefer Gemini when either side is non-Latin and both are plausible.
  const nonLatin = /[\u0590-\u05FF\u0600-\u06FF\u0400-\u04FF\u0900-\u097F]/.test(g + w);
  if (nonLatin) {
    if (gw >= ww) return g;
    // Whisper longer only if it still overlaps well with Gemini.
    return overlap >= 0.55 ? w : g;
  }
  if (gw > ww + 3 && gw > Math.ceil(ww * 1.6)) return w;
  // Prefer the longer of two agreeing drafts — short drafts are often paraphrases.
  if (Math.abs(gw - ww) >= 2) return gw > ww ? g : w;
  return w;
}

function textOverlap(left: string, right: string) {
  const a = new Set(
    left
      .toLowerCase()
      .split(/\s+/)
      .map((part) => part.replace(/[^\p{L}\p{N}]+/gu, ""))
      .filter((part) => part.length > 1),
  );
  const b = right
    .toLowerCase()
    .split(/\s+/)
    .map((part) => part.replace(/[^\p{L}\p{N}]+/gu, ""))
    .filter((part) => part.length > 1);
  if (!a.size || !b.length) return 0;
  let hit = 0;
  for (const word of b) if (a.has(word)) hit += 1;
  return hit / Math.max(a.size, b.length);
}

function stripStock(text: string) {
  return (text || "").replace(new RegExp(STOCK_EXTRA.source, "gi"), " ").replace(/\s+/g, " ").trim();
}

function hearInstruction(code: string, tag: string) {
  const name = langName(code);
  return `${LIVE_HEAR} LOCKED LANGUAGE: the speaker selected ${name}. Transcribe only in ${tag}. Do not detect, switch, or guess any other language. Write only in that language's usual script. Do not invent names or words from another language. If a word is unclear, omit that word — never replace it with a different word.`;
}

function describeWav(audio: Buffer) {
  if (audio.length < 44 || audio.toString("ascii", 0, 4) !== "RIFF" || audio.toString("ascii", 8, 12) !== "WAVE") return "not-wav";
  const format = audio.readUInt16LE(20);
  const channels = audio.readUInt16LE(22);
  const rate = audio.readUInt32LE(24);
  const bits = audio.readUInt16LE(34);
  const kind = format === 1 ? "pcm" : `format=${format}`;
  return `${kind} ${rate}Hz ${bits}-bit ${channels === 1 ? "mono" : `${channels}ch`}`;
}

function wavSeconds(audio: Buffer) {
  let pcm = audio.length > 44 ? audio.length - 44 : audio.length;
  let bytesPerSec = 16000 * 2;
  if (audio.length >= 44 && audio.toString("ascii", 0, 4) === "RIFF") {
    const rate = audio.readUInt32LE(24) || 16000;
    const channels = audio.readUInt16LE(22) || 1;
    const bits = audio.readUInt16LE(34) || 16;
    if (audio.toString("ascii", 36, 40) === "data") pcm = Math.min(audio.readUInt32LE(40), Math.max(0, audio.length - 44));
    bytesPerSec = rate * channels * (bits / 8);
  }
  return bytesPerSec > 0 ? pcm / bytesPerSec : 0;
}

/** Noise, an unclear marker, or no words: do not ask Gemini to invent a sentence. */
function liveSpeech(text: string) {
  const line = text.replace(/\s+/g, " ").trim();
  if (!line || /^\[?\s*unclear\s*\]?$/i.test(line) || /^nothing\.?$/i.test(line)) return "";
  if (!/[\p{L}\p{N}]/u.test(line)) return "";
  return line;
}

function onlyTranslation(raw: string) {
  return raw
    .replace(/^```[a-z]*\s*/i, "")
    .replace(/```$/i, "")
    .replace(/^(translation|translated text)\s*:\s*/i, "")
    .replace(/^["']|["']$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function geminiAudioMime(mime: string, ext: string) {
  const kind = (mime || "").toLowerCase();
  const suffix = (ext || "").toLowerCase();
  if (kind.includes("webm") || suffix === "webm") return "audio/webm";
  if (kind.includes("wav") || suffix === "wav") return "audio/wav";
  if (kind.includes("mpeg") || kind.includes("mp3") || suffix === "mp3") return "audio/mp3";
  if (kind.includes("ogg") || suffix === "ogg" || suffix === "oga") return "audio/ogg";
  return "audio/mp4";
}

function parseHeard(raw: string): SttResult {
  const trimmed = raw.trim().replace(/^```(?:json)?/i, "").replace(/```$/i, "").trim();
  const looksJson = trimmed.startsWith("{") || /"text"\s*:/.test(trimmed);
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (looksJson) {
    if (start < 0 || end <= start) return { text: "", lang: "" };
    try {
      const data = JSON.parse(trimmed.slice(start, end + 1)) as { text?: string; language?: string };
      return { text: String(data.text || "").trim(), lang: normLang(String(data.language || "")) };
    } catch {
      return { text: "", lang: "" };
    }
  }
  return { text: trimmed, lang: "" };
}

function looksLikeEnglish(text: string) {
  return /\b(the|and|you|are|is|what|how|hey|hello|yes|no|okay|ok|bro|six|seven|four|five|three|two|one|please|thanks|good|now)\b/i.test(
    text,
  );
}

export function detectLang(text: string): string {
  if (!text) return "";
  if (HEBREW.test(text)) return "he";
  if (ARABIC.test(text)) return "ar";
  if (CYRILLIC.test(text)) return "ru";
  if (CJK.test(text)) return "zh";
  if (HANGUL.test(text)) return "ko";
  if (DEVANAGARI.test(text)) return "hi";
  if (THAI.test(text)) return "th";
  if (GREEK.test(text)) return "el";
  if (GEORGIAN.test(text)) return "ka";
  if (ETHIOPIC.test(text)) return "am";
  if (BENGALI.test(text)) return "bn";
  if (TAMIL.test(text)) return "ta";
  if (/[A-Za-zÀ-ÿĀ-ž]/u.test(text)) return "en";
  return "";
}

export function matchesLang(text: string, language: string) {
  if (!text || isHallucination(text)) return false;
  const exact = canonicalSpeech(language) || language;
  if (exact === "pa") return /[\u0A00-\u0A7F]/.test(text);
  if (exact === "gu") return /[\u0A80-\u0AFF]/.test(text);
  if (exact === "te") return /[\u0C00-\u0C7F]/.test(text);
  if (exact === "kn") return /[\u0C80-\u0CFF]/.test(text);
  if (exact === "ml") return /[\u0D00-\u0D7F]/.test(text);
  const lang = speechBase(language) || exact;
  if (lang === "he") return HEBREW.test(text);
  if (lang === "ar" || lang === "fa" || lang === "ur") return ARABIC.test(text);
  if (lang === "ru" || lang === "uk" || lang === "bg") return CYRILLIC.test(text);
  if (lang === "ja" || lang === "zh") return CJK.test(text);
  if (lang === "ko") return HANGUL.test(text);
  if (lang === "hi") return DEVANAGARI.test(text);
  if (lang === "th") return THAI.test(text);
  if (lang === "el") return GREEK.test(text);
  if (lang === "ka") return GEORGIAN.test(text);
  if (lang === "am") return ETHIOPIC.test(text);
  if (lang === "bn") return BENGALI.test(text);
  if (lang === "ta") return TAMIL.test(text);
  if (HEBREW.test(text) || ARABIC.test(text) || CJK.test(text) || HANGUL.test(text)) return false;
  return /[A-Za-zÀ-ÿĀ-ž]/u.test(text);
}

export function normLang(code: string) {
  return canonicalSpeech(code);
}

function clip(text: string) {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > 80 ? `${clean.slice(0, 80)}…` : clean;
}

function mimeOf(filePath: string) {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".mp3") return "audio/mpeg";
  if (ext === ".wav") return "audio/wav";
  if (ext === ".ogg" || ext === ".oga") return "audio/ogg";
  if (ext === ".webm") return "audio/webm";
  return "audio/mp4";
}
