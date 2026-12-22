// Pure text-comparison helpers for the voice step's speech-to-text
// round-trip check (references/voice.md "Did the voice say the line?"):
// normalize text for comparison, measure character error rate, compare a
// transcribed line against its intended `text`/`say`, and check whether a
// synthesized clip's tail (a TAIL voiceFlag candidate) actually finished
// the last syllable. No I/O, no network — fully unit-testable. Expression tags
// (`[confident]`) are never heard as words, so every target is compared without them.

import { stripTags } from "./tags.mjs";
import { normalizeNumbers, primaryLang } from "./stt-numbers.mjs";
import { foldScript } from "./stt-script-fold.mjs";
import { DEFAULT_PRONOUNCE } from "./pronounce.mjs";

const ASCII_WORD = /[A-Za-z0-9]/;

/**
 * [written, spoken] pairs from pronunciation dictionaries (plan.json
 * meta.pronounce, a line's own `pronounce`, the built-in defaults): a name
 * written "Claude" and spoken "클로드". Only entries with a `say` count.
 * Later maps win, like pronounce.mjs spokenText.
 * @param {string|null|undefined} lang film or line language
 * @param {...(Record<string,{say?:string}>|null|undefined)} maps film dictionary, then line dictionary
 * @returns {[string,string][]}
 */
export function pronounceFolds(lang, ...maps) {
  const key = String(lang || "").slice(0, 2).toLowerCase();
  const merged = Object.assign({}, DEFAULT_PRONOUNCE[key] || DEFAULT_PRONOUNCE.en, ...maps.filter(Boolean));
  return Object.entries(merged)
    .filter(([word, e]) => word && e && typeof e.say === "string" && e.say && e.say !== word)
    .map(([word, e]) => [word, e.say])
    .sort((a, b) => b[1].length - a[1].length);
}

function spokenPattern(spoken) {
  const esc = spoken.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pre = ASCII_WORD.test(spoken[0]) ? "(?<![A-Za-z0-9])" : "";
  const post = ASCII_WORD.test(spoken[spoken.length - 1]) ? "(?![A-Za-z0-9])" : "";
  return new RegExp(pre + esc + post, "giu");
}

/** Writes each spoken respelling back as the written name, so a name read as its `say` form is not an error. */
function foldNames(s, names) {
  let t = s;
  for (const [written, spoken] of names || []) t = t.replace(spokenPattern(spoken), () => written);
  return t;
}

/**
 * The text as it is compared, before lowercasing and stripping: width forms
 * unified (NFKC), spoken respellings folded to written names, Traditional
 * Chinese folded to Simplified, numbers written as digits, Japanese kana
 * folded, Korean -예요/-에요 written one way. Both sides of a comparison go through the same steps.
 * @param {string} s
 * @param {string|null} [lang]
 * @param {[string,string][]|null} [names] pronounceFolds()
 */
export function fold(s, lang = null, names = null) {
  const primary = primaryLang(lang);
  let t = foldNames(String(s ?? "").normalize("NFKC"), names);
  t = foldScript(t, primary === "zh" ? "zh" : null);
  t = normalizeNumbers(t, lang);
  t = foldScript(t, primary === "ja" ? "ja" : null);
  return foldScript(t, primary === "ko" ? "ko" : null);
}

/**
 * Lowercase and strip whitespace/punctuation, keeping letters and digits of
 * any script (Korean included) so character error rate isn't inflated by
 * spacing/punctuation differences between the intended text and what the
 * STT model transcribed. The text is folded first (`fold`) so number words,
 * Traditional/Simplified Chinese, kana and name respellings do not count as errors.
 * @param {string} s
 * @param {string|null} [lang]
 * @param {[string,string][]|null} [names]
 */
export function normalize(s, lang = null, names = null) {
  return fold(s, lang, names)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

/** Levenshtein (edit) distance between two strings, character by character. */
function levenshtein(a, b) {
  const n = a.length;
  const m = b.length;
  if (n === 0) return m;
  if (m === 0) return n;
  let prev = new Array(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;
  for (let i = 1; i <= n; i++) {
    const cur = [i];
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost));
    }
    prev = cur;
  }
  return prev[m];
}

/**
 * Character error rate: normalized edit distance between `a` (the intended
 * target) and `b` (what was heard), divided by the normalized target's
 * length (floored at 1 so an empty target never divides by zero).
 * @param {string} a target text
 * @param {string} b heard text
 * @param {string|null} [lang] the line's language, for number and script rules
 * @param {[string,string][]|null} [names] pronounceFolds()
 * @returns {number}
 */
export function cer(a, b, lang = null, names = null) {
  const na = normalize(a, lang, names);
  const nb = normalize(b, lang, names);
  return levenshtein(na, nb) / Math.max(1, na.length);
}

function tokenize(s) {
  return String(s ?? "")
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Token-level diff between `target` and `heard`: aligns whitespace-split
 * tokens (normalized for comparison, original spelling reported) and
 * returns only the spans that differ, each as one {want, heard} entry
 * (consecutive differing tokens are joined into a single span).
 * @param {string} target
 * @param {string} heard
 * @returns {{want:string, heard:string}[]}
 */
function tokenDiffs(target, heard) {
  const a = tokenize(target);
  const b = tokenize(heard);
  const an = a.map((t) => normalize(t));
  const bn = b.map((t) => normalize(t));
  const n = a.length;
  const m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = 0; i <= n; i++) dp[i][0] = i;
  for (let j = 0; j <= m; j++) dp[0][j] = j;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      if (an[i - 1] === bn[j - 1]) {
        dp[i][j] = dp[i - 1][j - 1];
      } else {
        dp[i][j] = 1 + Math.min(dp[i - 1][j - 1], dp[i - 1][j], dp[i][j - 1]);
      }
    }
  }

  const ops = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && an[i - 1] === bn[j - 1]) {
      ops.push({ type: "match" });
      i--;
      j--;
    } else if (i > 0 && j > 0 && dp[i][j] === dp[i - 1][j - 1] + 1) {
      ops.push({ type: "sub", want: a[i - 1], heard: b[j - 1] });
      i--;
      j--;
    } else if (i > 0 && dp[i][j] === dp[i - 1][j] + 1) {
      ops.push({ type: "del", want: a[i - 1] });
      i--;
    } else {
      ops.push({ type: "ins", heard: b[j - 1] });
      j--;
    }
  }
  ops.reverse();

  const diffs = [];
  let cur = null;
  for (const op of ops) {
    if (op.type === "match") {
      if (cur) {
        diffs.push(cur);
        cur = null;
      }
      continue;
    }
    if (!cur) cur = { want: [], heard: [] };
    if (op.want != null) cur.want.push(op.want);
    if (op.heard != null) cur.heard.push(op.heard);
  }
  if (cur) diffs.push(cur);

  return diffs.map((d) => ({ want: d.want.join(" "), heard: d.heard.join(" ") }));
}

/**
 * Compare a transcribed line against its intended `text` (caption) and, if
 * present, `say` (what was actually spoken — pronunciation-rewritten for
 * names/numbers/English terms per references/voice.md). Character error
 * rate is the MIN over both targets, since a correct reading of `say` can
 * legitimately transcribe differently from `text` (e.g. "UTM" read as
 * "유티엠" vs spelled "UTM" — either is a correct read, only `text` should
 * be penalized, `say` should not).
 * `lang` (optional) applies that language's rules (numbers, Simplified/
 * Traditional, kana) to both sides before comparing, so "2 nm" heard as "two
 * nanometers" is not an error. `names` (pronounceFolds) folds a name spoken as
 * its respelling back to the written name on both sides.
 * @param {{text:string, say?:string, heard:string, lang?:string|null, names?:[string,string][]|null}} args
 * @returns {{cer:number, against:"text"|"say", diffs:{want:string,heard:string}[]}}
 */
export function compareLine({ text, say, heard, lang = null, names = null }) {
  const candidates = [{ key: "text", value: stripTags(text) }];
  if (say != null) candidates.push({ key: "say", value: stripTags(say) });

  let best = null;
  for (const c of candidates) {
    const c_er = cer(c.value, heard, lang, names);
    if (!best || c_er < best.cer) {
      best = { against: c.key, cer: c_er, target: c.value };
    }
  }

  const diffs = tokenDiffs(fold(best.target, lang, names), fold(heard, lang, names));
  return { cer: best.cer, against: best.against, diffs };
}

// STT has its own error, so only a gross mismatch is flagged: most of the
// line wrong, or a take clearly shorter (dropped words, cut off) or longer
// (babble, words that were never in the script) than the line.
const GROSS_CER = 0.5;
const MIN_LENGTH_RATIO = 0.7;
const MAX_LENGTH_RATIO = 1.4;

/**
 * Whether a take is wrong beyond STT's own noise. Near-homophones, names and
 * spacing differences never trip it.
 * @param {string} target the line as it should be heard (`say ?? text`)
 * @param {string} heard the STT transcript
 * @param {number} lineCer the error rate from compareLine
 * @param {string|null} [lang] the line's language, for number and script rules
 * @param {[string,string][]|null} [names] pronounceFolds()
 */
export function isGrossMismatch(target, heard, lineCer, lang = null, names = null) {
  if (lineCer > GROSS_CER) return true;
  const nt = normalize(stripTags(target), lang, names).length;
  if (nt === 0) return false;
  const ratio = normalize(heard, lang, names).length / nt;
  return ratio < MIN_LENGTH_RATIO || ratio > MAX_LENGTH_RATIO;
}

/**
 * Whether `heard` ends with the same final two normalized characters as
 * `target` — a cheap proxy for "the last syllable was not cut off",
 * complementing the qwen3 provider's own tail-RMS gate (voiceFlag TAIL).
 * @param {string} target
 * @param {string} heard
 * @param {string|null} [lang] the line's language, for number and script rules
 * @param {[string,string][]|null} [names] pronounceFolds()
 */
export function tailCleared(target, heard, lang = null, names = null) {
  const nt = normalize(stripTags(target), lang, names);
  const nh = normalize(heard, lang, names);
  if (nt.length === 0) return true;
  const tail = nt.slice(-2);
  return nh.endsWith(tail);
}

const SENTENCE_END = /[.?!。？！]+(?=\s|$)|[。？！]+/u;

/**
 * Sentence-end audit on the transcript: for each sentence of `target`, whether its final character
 * (normalized) is matched in `heard` by a character alignment (longest common subsequence). A final
 * syllable that a cut removed is usually missing or changed in the transcript; one the model fills in
 * from context is not caught here (the waveform END_CUT check is the gate).
 * @param {string} target
 * @param {string} heard
 * @param {string|null} [lang]
 * @param {[string,string][]|null} [names] pronounceFolds()
 * @returns {{sentence:number, final:string, heard:boolean}[]}
 */
export function sentenceEnds(target, heard, lang = null, names = null) {
  const parts = stripTags(target)
    .split(SENTENCE_END)
    .map((p) => normalize(p, lang, names))
    .filter(Boolean);
  if (!parts.length) return [];
  const t = parts.join("");
  const matched = matchedTargetIndexes(t, normalize(heard, lang, names));
  let end = 0;
  return parts.map((p, i) => {
    end += p.length;
    return { sentence: i + 1, final: t[end - 1], heard: matched.has(end - 1) };
  });
}

/** Indexes of `a` that a longest-common-subsequence alignment with `b` matches. */
function matchedTargetIndexes(a, b) {
  const n = a.length;
  const m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out = new Set();
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.add(i);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
    else j++;
  }
  return out;
}

// Canonical basic colour terms across common scripts so a 1-char semantic swap
// (e.g. yellow -> red on a short line, CER ~0.09) is surfaced for review even
// when overall CER stays well below GROSS_CER.
const COLOR_PATTERNS = [
  ["red", /(?<![a-z])red(?![a-z])|빨간|빨강|붉은|红|赤/gu],
  ["yellow", /(?<![a-z])yellow(?![a-z])|노란|노랑|黄/gu],
  ["blue", /(?<![a-z])blue(?![a-z])|파란|파랑|蓝|青/gu],
  ["green", /(?<![a-z])green(?![a-z])|초록|녹색|연두|绿|緑/gu],
  ["orange", /(?<![a-z])orange(?![a-z])|주황|橙/gu],
  ["black", /(?<![a-z])black(?![a-z])|검정|검은|까만|黑|黒/gu],
  ["white", /(?<![a-z])white(?![a-z])|하얀|하양|흰색|白/gu],
  ["purple", /(?<![a-z])purple(?![a-z])|보라|紫/gu],
  ["pink", /(?<![a-z])pink(?![a-z])|분홍|핑크|粉红/gu],
  ["brown", /(?<![a-z])brown(?![a-z])|갈색|棕|茶色/gu],
  ["gray", /(?<![a-z])gr[ae]y(?![a-z])|회색|灰/gu],
];

const SHORT_LINE_NORM_MAX = 24;

function extractNumbers(foldedLower) {
  return foldedLower.match(/\d+(?:\.\d+)?/g) || [];
}

function extractColors(foldedLower) {
  const found = new Set();
  for (const [canon, re] of COLOR_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(foldedLower)) found.add(canon);
  }
  return found;
}

function multisetDiff(a, b) {
  const counts = new Map();
  for (const x of b) counts.set(x, (counts.get(x) || 0) + 1);
  const missing = [];
  for (const x of a) {
    const c = counts.get(x) || 0;
    if (c > 0) counts.set(x, c - 1);
    else missing.push(x);
  }
  return missing;
}

/**
 * Detect high-impact key-term substitutions (numbers or basic colour words)
 * that can produce a low overall CER (e.g. a 1-character colour or digit swap
 * on a short line) while flipping the spoken meaning.
 * Returns an empty array when no key-term mismatch is detected.
 * @param {string} target
 * @param {string} heard
 * @param {string|null} [lang]
 * @param {[string,string][]|null} [names]
 * @returns {{kind:"number"|"color", want:string, heard:string}[]}
 */
export function keyTermMismatch(target, heard, lang = null, names = null) {
  const ft = fold(stripTags(target), lang, names).toLowerCase();
  const fh = fold(String(heard ?? ""), lang, names).toLowerCase();
  const issues = [];

  const tNums = extractNumbers(ft);
  const hNums = extractNumbers(fh);
  const missingNums = multisetDiff(tNums, hNums);
  const extraNums = multisetDiff(hNums, tNums);
  if (missingNums.length || extraNums.length) {
    issues.push({ kind: "number", want: missingNums.join(","), heard: extraNums.join(",") });
  }

  const tColors = extractColors(ft);
  const hColors = extractColors(fh);
  const missingColors = [...tColors].filter((c) => !hColors.has(c));
  const extraColors = [...hColors].filter((c) => !tColors.has(c));
  const normLen = normalize(stripTags(target), lang, names).length;
  if (missingColors.length && (extraColors.length || normLen <= SHORT_LINE_NORM_MAX)) {
    issues.push({ kind: "color", want: missingColors.join(","), heard: extraColors.join(",") });
  }

  return issues;
}
