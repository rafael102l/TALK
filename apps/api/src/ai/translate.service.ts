import { Injectable, Logger } from "@nestjs/common";
import { LANGUAGE_BY_CODE, isLanguageCode, speechPrompt } from "@talk/shared";
import { faithfulnessReason, wrongScript } from "./gate";
import {
  collapseRepeats,
  geminiThinkingConfig,
  isMeaninglessGibberish,
  isStutterGarbage,
  isTranslatorRefusal,
} from "./stt.service";

const GEMINI_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-flash-lite-latest",
  "gemini-2.5-flash",
  "gemini-2.0-flash-lite",
];

function langName(code: string) {
  return speechPrompt(code) || (isLanguageCode(code) ? LANGUAGE_BY_CODE[code].nameEn : code);
}

export type TranslateContext = {
  speakerGender?: string;
  listenerGender?: string;
};

function genderWord(value?: string) {
  if (value === "female") return "female";
  if (value === "child") return "child";
  if (value === "male") return "male";
  return "";
}

function genderLines(ctx?: TranslateContext) {
  const speaker = genderWord(ctx?.speakerGender);
  const listener = genderWord(ctx?.listenerGender);
  return [
    speaker
      ? `Speaker (first person) profile gender: ${speaker}. Inflect first-person forms to match.`
      : "Speaker profile gender is unknown. Infer first-person gender from the source; do not default every verb to masculine.",
    listener
      ? `Listener / addressee (second person) profile gender: ${listener}. Inflect direct address, imperatives, vocatives, and 2nd-person adjectives to match this person only.`
      : "Listener / addressee profile gender is unknown. Infer 2nd-person gender from the source; do not default every verb to masculine.",
    "A sentence may contain several people. Keep them distinct: (1) the speaker, (2) the addressee being spoken to, (3) any third party.",
    "Example: «תגידי לי מה קורה עם הבחורה השנייה מתי היא באה או היא אמרה לי להגיד את זה» — «תגידי» is feminine 2nd-person to the listener; «הבחורה השנייה / היא» is a different female third party. Do not mix those two.",
    "Never apply the addressee's gender to a third person. Never collapse two subjects into one. Parse pronouns (הוא/היא/את/אתה/you/she/he) against the person they actually refer to.",
  ];
}

function writtenChatPrompt(source: string, target: string, names: string[], ctx?: TranslateContext) {
  return [
    "You are a ZERO-HALLUCINATION chat translator. Translate personal 1:1 messages only — not an assistant, not a rewriter.",
    `Source is likely ${langName(source)}. Translate into ${langName(target)} for the other person's phone.`,
    "ABSOLUTE RULES:",
    "1) Translate ONLY the exact meaning, tone, slang, and intent of the source. Do not add, omit, soften, polish, or invent anything.",
    "2) If the source is only symbols or punctuation (???, !!!, $#@), repeated letters or laughter (ממממ, חחחחח, חעחעחע, hahaha), gibberish, or keyboard smash, return that EXACT source text unchanged, including the same count of each mark. Never invent a sentence or a reply such as «I didn't understand» / «לא הבנתי».",
    "3) Real messages keep the same spirit and wording intent in the target language — closest natural equivalent, not a clinical rewrite, and not a longer explanation.",
    "Tone: write the line a native speaker would actually send in chat. Recognize slang, nicknames, flirting, and intimate phrasing.",
    "Examples of the required feel: «מה המצב בובה שלי» is a warm/intimate check-in, not a robotic «what is the situation my doll»; «בא לי לשכב איתך» keeps the sexual/intimate intent in natural target slang, not a clinical or literal wording.",
    "Do not upgrade slang into formal speech. Do not invent extra intimacy, extra clauses, greetings, or explanations that are not in the source.",
    "CRITICAL: Translate ONLY what was written. If the source is short, stay short. A question stays a question. A ? or ! stays in the same place and the same count: «למה ככה ?» ends with ?.",
    "If the words are clearly a different language than the hint, translate from the actual language.",
    "Write in the target language's usual script. Do not transliterate into Latin letters unless that language is normally written in Latin.",
    "Every number stays that exact number. Copy personal names in the original spelling.",
    "Copy every ⟦0⟧ marker exactly. It stands for an email, link, phone, fax, code, or number. Do not translate it, spell it out, or change it.",
    ...genderLines(ctx),
    names.length ? `Names that may appear: ${names.join(", ")}.` : "",
    "OUTPUT: return only the clean translated message (or the unchanged gibberish source).",
    "No preface, no labels, no quotes around the whole output, no explanations, no translator notes, no comments in parentheses or brackets, no alternative translations, no repeated copy of the same line.",
  ]
    .filter(Boolean)
    .join(" ");
}

function spokenWalkiePrompt(source: string, target: string, names: string[]) {
  return [
    `Someone just spoke this walkie-talkie message. The likely language is ${langName(source)}.`,
    `Translate it into ${langName(target)} for the listener's device.`,
    "ZERO-HALLUCINATION: Translate ONLY what was said. Do not add any sentence, clause, greeting, goodbye, question, or explanation that is not in the source.",
    "Do not pad, expand, or 'help' the speaker. If the source is short, the translation must stay short.",
    "Never stretch filler sounds (uh, ah, oh, hmm, אהה, אממ) into long moans or repeated syllables. One short filler is enough, then the real words.",
    "If the source is gibberish, nonsense stutter, or the same syllable repeated, return that source text unchanged or empty — never invent a dramatic line or a refusal such as «I didn't understand».",
    "If the words are clearly a different language than the hint, translate from the actual language.",
    "Write in the target language's usual script. Do not transliterate into Latin letters unless that language is normally written in Latin.",
    "Word lock: every source word keeps its own meaning. The intent stays the same. Do not change a word into a different word.",
    "Do not swap a word for a synonym, a cleaner phrase, or a more natural sentence.",
    "Example of the required match: מה שלומך אחי stays that same check-in to a brother. It must not become a different greeting.",
    "Example of the required match: תבוא לבית הזה פה למעלה keeps come, this house, here, and up. It must not become a smoother invitation.",
    "Same words, same intent, same tone, same number of ideas — nothing extra and nothing missing.",
    "A question stays a question. Slang stays that slang, with the same sense, not a formal replacement.",
    "Every number stays that exact number. If they said 6, write 6 — never 4.",
    "Do not summarize. Do not casualize. Do not guess a cleaner or longer sentence.",
    "Do not turn a name or a title into something else. Copy personal names in the original spelling.",
    names.length ? `Names that may appear: ${names.join(", ")}.` : "",
    "Return only the translation — no quotes, no labels, no commentary.",
  ]
    .filter(Boolean)
    .join(" ");
}

function understandPrompt(
  source: string,
  target: string,
  names: string[],
  written = false,
  ctx?: TranslateContext,
) {
  return written
    ? writtenChatPrompt(source, target, names, ctx)
    : spokenWalkiePrompt(source, target, names);
}

/** Put the source's leading/trailing marks back if the model moved or dropped them. */
function keepEdgeMarks(source: string, translated: string) {
  const src = (source || "").trim();
  let out = (translated || "").trim();
  if (!src || !out) return out;
  const lead = src.match(/^[^\p{L}\p{N}]+/u)?.[0] || "";
  const trail = src.match(/[^\p{L}\p{N}]+$/u)?.[0] || "";
  const leadMarks = lead.replace(/\s/g, "");
  const trailMarks = trail.replace(/\s/g, "");
  if (leadMarks) {
    const have = (out.match(/^[^\p{L}\p{N}]+/u)?.[0] || "").replace(/\s/g, "");
    if (have !== leadMarks) out = `${lead.trimEnd()}${out.replace(/^[^\p{L}\p{N}]+/u, "")}`;
  }
  if (trailMarks) {
    const have = (out.match(/[^\p{L}\p{N}]+$/u)?.[0] || "").replace(/\s/g, "");
    if (have !== trailMarks) {
      const body = out.replace(/[^\p{L}\p{N}]+$/u, "").trimEnd();
      out = `${body}${/^\s/.test(trail) ? " " : ""}${trailMarks}`;
    }
  }
  return out;
}

const DIGIT_ROWS: Record<string, string> = {
  ar: "٠١٢٣٤٥٦٧٨٩",
  fa: "۰۱۲۳۴۵۶۷۸۹",
  ur: "۰۱۲۳۴۵۶۷۸۹",
  ps: "۰۱۲۳۴۵۶۷۸۹",
  hi: "०१२३४५६७८९",
  mr: "०१२३४५६७८९",
  ne: "०१२३४५६७८९",
  bn: "০১২৩৪৫৬৭৮৯",
  pa: "੦੧੨੩੪੫੬੭੮੯",
  gu: "૦૧૨૩૪૫૬૭૮૯",
  or: "୦୧୨୩୪୫୬୭୮୯",
  ta: "௦௧௨௩௪௫௬௭௮௯",
  te: "౦౧౨౩౪౫౬౭౮౯",
  kn: "೦೧೨೩೪೫೬೭೮೯",
  ml: "൦൧൨൩൪൫൬൭൮൯",
  si: "෦෧෨෩෪෫෬෭෮෯",
  th: "๐๑๒๓๔๕๖๗๘๙",
  lo: "໐໑໒໓໔໕໖໗໘໙",
  my: "၀၁၂၃၄၅၆၇၈၉",
  km: "០១២៣៤៥៦៧៨៩",
};

const DIGIT_GLYPHS = ["0123456789", ...new Set(Object.values(DIGIT_ROWS))];

function westernDigit(ch: string) {
  for (const row of DIGIT_GLYPHS) {
    const at = row.indexOf(ch);
    if (at >= 0) return at;
  }
  return -1;
}

function glyphsFor(target: string) {
  const key = (target || "").toLowerCase().split("-")[0];
  return DIGIT_ROWS[key] || "0123456789";
}

function convertDigits(value: string, target: string) {
  const glyphs = glyphsFor(target);
  return [...value].map((ch) => {
    const at = westernDigit(ch);
    return at < 0 ? ch : glyphs[at];
  }).join("");
}

type LiteralKind = "frozen" | "number";

function matchLiteralAt(slice: string): { len: number; kind: LiteralKind } | null {
  const email = slice.match(/^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/);
  if (email) return { len: email[0].length, kind: "frozen" };
  const url = slice.match(/^(?:https?:\/\/|www\.)[^\s<>)\]]+/i);
  if (url) {
    const raw = url[0].replace(/[.,!?;:]+$/u, "");
    if (raw.length > 4) return { len: raw.length, kind: "frozen" };
  }
  const handle = slice.match(/^@[A-Za-z0-9._]{2,}/);
  if (handle) return { len: handle[0].length, kind: "frozen" };
  const ip = slice.match(/^(?:\d{1,3}\.){3}\d{1,3}(?!\d)/);
  if (ip) return { len: ip[0].length, kind: "frozen" };
  const code = slice.match(/^[A-Za-z][A-Za-z0-9]*[-_]?\d[A-Za-z0-9\-]*/);
  if (code && /\d/.test(code[0])) return { len: code[0].length, kind: "frozen" };
  const digit = DIGIT_GLYPHS.join("");
  const num = slice.match(new RegExp(`^[$€£₪¥₹]?\\+?\\(?[${digit}]+[${digit}\\s.\\-/:(),]*`, "u"));
  if (num) {
    const trimmed = num[0].replace(/[\s.\-/:(),+]+$/u, "");
    if (trimmed && [...trimmed].some((ch) => westernDigit(ch) >= 0)) return { len: trimmed.length, kind: "number" };
  }
  return null;
}

/** Emails, links, and codes stay byte for byte. Numbers keep every digit; only the glyph may change. */
function lockLiteral(text: string, target: string) {
  const parts: { token: string; value: string; kind: LiteralKind }[] = [];
  let masked = "";
  let local = "";
  let only = true;
  let i = 0;
  while (i < text.length) {
    const found = matchLiteralAt(text.slice(i));
    if (!found) {
      const ch = text[i];
      if (/\p{L}/u.test(ch)) only = false;
      masked += ch;
      local += ch;
      i += 1;
      continue;
    }
    const raw = text.slice(i, i + found.len);
    const token = `⟦${parts.length}⟧`;
    parts.push({ token, value: raw, kind: found.kind });
    masked += token;
    local += found.kind === "number" ? convertDigits(raw, target) : raw;
    i += found.len;
  }
  return {
    only,
    masked,
    local,
    restore(translated: string) {
      let out = translated;
      const missing: string[] = [];
      for (let n = 0; n < parts.length; n += 1) {
        const part = parts[n];
        const shown = part.kind === "number" ? convertDigits(part.value, target) : part.value;
        const slot = new RegExp(`⟦\\s*${n}\\s*⟧`, "u");
        if (slot.test(out)) out = out.replace(slot, shown);
        else if (!out.includes(shown) && !out.includes(part.value)) missing.push(shown);
      }
      if (missing.length) out = `${out} ${missing.join(" ")}`.trim();
      return out;
    },
  };
}

function cleanWrittenOutput(raw: string) {
  const stripped = (raw || "").replace(/^["'`]+|["'`]+$/g, "").trim();
  const lines = stripped
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const deduped: string[] = [];
  for (const line of lines) {
    if (deduped[deduped.length - 1] === line) continue;
    if (deduped.join(" ") === line) continue;
    deduped.push(line);
  }
  return collapseRepeats(deduped.join("\n").replace(/[ \t]+/g, " ").trim());
}

function acceptedTranslation(source: string, raw: string, target: string, written = false) {
  const out = collapseRepeats((raw || "").replace(/\s+/g, " ").trim());
  if (!out) return { text: "", reason: "empty" };
  // Never accept invented refusals / "I didn't understand your message".
  if (isTranslatorRefusal(out)) return { text: "", reason: "refusal" };
  if (isStutterGarbage(out)) return { text: "", reason: "speech" };
  // Typed chat: deliver a good target-script translation even if sentence-count is imperfect.
  if (written) {
    // If the model "translated" gibberish into something else, reject so caller can pass-through.
    if (isMeaninglessGibberish(source) && out !== source.replace(/\s+/g, " ").trim()) {
      return { text: "", reason: "gibberish" };
    }
    if (target && wrongScript(out, target) && !isMeaninglessGibberish(source)) {
      return { text: "", reason: "script" };
    }
    return { text: out, reason: "" };
  }
  const reason = faithfulnessReason(source, out, target);
  if (reason) return { text: "", reason };
  return { text: out, reason: "" };
}

@Injectable()
export class TranslateService {
  private readonly logger = new Logger(TranslateService.name);
  private readonly dead = new Set<string>();
  private preferred: string | null = null;

  async translate(
    text: string,
    source: string,
    target: string,
    names: string[] = [],
    written = false,
    ctx?: TranslateContext,
  ): Promise<{ text: string; reason: string }> {
    if (!text || source === target) return { text, reason: "" };
    const locked = written ? lockLiteral(text, target) : null;
    // Gibberish, symbols, laughter, or a message that is only an address / number: no LLM.
    if (isMeaninglessGibberish(text) || locked?.only) {
      this.logger.log(`Translate pass-through ${source}->${target} "${clip(locked?.local || text)}"`);
      return { text: locked?.local ?? text, reason: "" };
    }
    const modelText = locked?.masked ?? text;
    const started = Date.now();
    const geminiKey = process.env.GEMINI_API_KEY;
    const openaiKey = process.env.OPENAI_API_KEY;
    let engine = "none";
    let out = "";
    let reason = "";
    if (geminiKey) {
      const raw = await this.viaGemini(modelText, source, target, geminiKey, names, written, ctx).catch(() => "");
      // Word-lock gate is a second paid Gemini call — run it only when the draft is
      // already flagged as off-rules (extra/missing sentence, changed number, wrong
      // script, garbled). A clean draft is trusted and skips the gate.
      const needsHold = Boolean(raw) && Boolean(acceptedTranslation(modelText, raw, target, written).reason);
      const held = needsHold
        ? await this.holdToWords(modelText, raw, source, target, geminiKey, written, ctx).catch(() => raw)
        : "";
      const checked = acceptedTranslation(modelText, held || raw, target, written);
      if (checked.text) {
        out = written ? keepEdgeMarks(text, locked ? locked.restore(cleanWrittenOutput(checked.text)) : cleanWrittenOutput(checked.text)) : checked.text;
        engine = "gemini";
      } else {
        reason = checked.reason;
      }
    }
    if (!out && openaiKey) {
      const strict = await this.viaOpenAi(
        modelText,
        source,
        target,
        openaiKey,
        names,
        written,
        "gpt-4o",
        written ? 10000 : 10000,
        ctx,
      ).catch(() => "");
      // Same word-lock gate, only when the OpenAI draft is itself flagged as off-rules.
      const needsHold = Boolean(strict) && Boolean(acceptedTranslation(modelText, strict, target, written).reason);
      const held = needsHold
        ? await this.holdToWords(modelText, strict, source, target, geminiKey || "", written, ctx).catch(() => strict)
        : "";
      const checked = acceptedTranslation(modelText, held || strict, target, written);
      if (checked.text) {
        out = written ? keepEdgeMarks(text, locked ? locked.restore(cleanWrittenOutput(checked.text)) : cleanWrittenOutput(checked.text)) : checked.text;
        engine = "openai";
        reason = "";
      } else if (checked.reason) {
        reason = checked.reason;
      }
    }
    // If every engine refused / hallucinated, still deliver the raw source for typed chat.
    if (!out && written && text) {
      this.logger.log(`Translate fallback pass-through ${source}->${target} reason=${reason || "empty"}`);
      return { text: locked?.local ?? text, reason: "" };
    }
    this.logger.log(`Translate ${engine} ${source}->${target} ${Date.now() - started}ms "${clip(out)}"`);
    return { text: out, reason: out ? "" : reason || "empty" };
  }

  private async viaGemini(
    text: string,
    source: string,
    target: string,
    key: string,
    names: string[],
    written = false,
    ctx?: TranslateContext,
  ) {
    const known = names.filter(Boolean).slice(0, 12);
    const prompt = understandPrompt(source, target, known, written, ctx);
    const timeoutMs = written ? 8000 : 8000;
    const models = [
      this.preferred && !this.dead.has(this.preferred) ? this.preferred : "",
      ...GEMINI_MODELS,
    ].filter((model, index, all) => model && !this.dead.has(model) && all.indexOf(model) === index);

    for (const model of models) {
      try {
        const generationConfig: Record<string, unknown> = {
          temperature: 0,
          maxOutputTokens: written ? 1024 : 1024,
        };
        const thinkingConfig = geminiThinkingConfig(model);
        if (thinkingConfig) generationConfig.thinkingConfig = thinkingConfig;
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: AbortSignal.timeout(timeoutMs),
            body: JSON.stringify({
              contents: [{ role: "user", parts: [{ text: `${prompt}\n\n${text}` }] }],
              generationConfig,
            }),
          },
        );
        if (!res.ok) {
          this.logger.warn(`Gemini ${model} failed: ${res.status}`);
          if (res.status === 404) this.dead.add(model);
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
        if (finish === "MAX_TOKENS") {
          this.logger.warn(`Gemini translate ${model} truncated (MAX_TOKENS)`);
          continue;
        }
        const raw =
          candidate?.content?.parts
            ?.map((part) => part.text || "")
            .join("")
            .trim() ?? "";
        const clean = raw.replace(/^["']|["']$/g, "").trim();
        if (clean) {
          this.preferred = model;
          return clean;
        }
      } catch (error) {
        this.logger.warn(`Gemini ${model} error: ${(error as Error).message}`);
      }
    }
    return "";
  }

  private async holdToWords(
    source: string,
    draft: string,
    from: string,
    to: string,
    key: string,
    written = false,
    ctx?: TranslateContext,
  ) {
    if (!key || !draft) return draft;
    const model =
      this.preferred && !this.dead.has(this.preferred)
        ? this.preferred
        : GEMINI_MODELS.find((item) => !this.dead.has(item)) || "";
    if (!model) return draft;
    const prompt = written
      ? [
          "Fix this personal-chat translation so it is natural in the target language and script.",
          `Source language: ${langName(from)}. Target language: ${langName(to)}.`,
          "Keep the meaning, slang, and intimacy. Keep speaker / addressee / third-party genders distinct.",
          "Copy every ⟦0⟧ marker exactly. Do not translate it or turn it into words.",
          ...genderLines(ctx),
          "Return only the clean translated message — no notes, no parentheses comments, no duplicate lines.",
          `Source: ${source}`,
          `Draft: ${draft}`,
        ].join("\n")
      : [
          "You are the word-lock gate.",
          `Source language: ${langName(from)}. Target language: ${langName(to)}.`,
          "Compare the draft with the source.",
          "Every source word keeps its own meaning. The intent stays the same.",
          "If the draft drops, adds, or replaces any word or intent, rewrite it word for word.",
          "מה שלומך אחי stays that same check-in to a brother.",
          "תבוא לבית הזה פה למעלה keeps come, this house, here, and up.",
          "If the draft already matches every word and the intent, return the draft unchanged.",
          "Return only the translation.",
          `Source: ${source}`,
          `Draft: ${draft}`,
        ].join("\n");
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: AbortSignal.timeout(5000),
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0,
              maxOutputTokens: 1024,
              ...(geminiThinkingConfig(model) ? { thinkingConfig: geminiThinkingConfig(model) } : {}),
            },
          }),
        },
      );
      if (!res.ok) return draft;
      const data = (await res.json()) as {
        candidates?: {
          finishReason?: string;
          content?: { parts?: { text?: string }[] };
        }[];
      };
      const candidate = data.candidates?.[0];
      if (String(candidate?.finishReason || "").toUpperCase() === "MAX_TOKENS") return draft;
      const clean =
        candidate?.content?.parts
          ?.map((part) => part.text || "")
          .join("")
          .trim()
          .replace(/^["']|["']$/g, "")
          .trim() ?? "";
      if (clean && clean !== draft) this.logger.log(`Gate literal ${from}->${to}`);
      return clean || draft;
    } catch (error) {
      this.logger.warn(`Gate literal error: ${(error as Error).message}`);
      return draft;
    }
  }

  private async viaOpenAi(
    text: string,
    source: string,
    target: string,
    key: string,
    names: string[],
    written = false,
    model = "gpt-4o",
    timeoutMs = 5000,
    ctx?: TranslateContext,
  ) {
    const known = names.filter(Boolean).slice(0, 12);
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: understandPrompt(source, target, known, written, ctx) },
          { role: "user", content: text },
        ],
        temperature: 0,
        max_tokens: written ? 1024 : 1024,
      }),
    });
    if (!res.ok) throw new Error(String(res.status));
    const data = (await res.json()) as {
      choices?: {
        finish_reason?: string;
        message?: { content?: string };
      }[];
    };
    const choice = data.choices?.[0];
    if (String(choice?.finish_reason || "").toLowerCase() === "length") {
      throw new Error("truncated");
    }
    return choice?.message?.content?.trim().replace(/^["']|["']$/g, "") ?? "";
  }
}

function clip(text: string) {
  const clean = (text || "").replace(/\s+/g, " ").trim();
  return clean.length > 80 ? `${clean.slice(0, 80)}…` : clean || "empty";
}
