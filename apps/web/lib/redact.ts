// User intent: defence in depth for the public site — every run text the web serves (transcripts,
// metrics, splat views) passes the SAME personal-data redaction the publish gate applies
// (harness/blenderbench/transcript_safety.py redact_text), so a leak the gate missed still never renders.
// Rules are mirrored, not shared: the fixture __fixtures__/redactionCases.json pins both.

export const PLACEHOLDERS = [
  "<home>", "<repo>", "<runner>", "<dir>", "<user>", "<ip>", "<host>", "<email>", "<secret>",
] as const;

/** A separator at any escaping depth: "/", a run of backslashes (raw, JSON, JSON-in-JSON), a JSON-escaped
 * slash, the backslash-u 005c / 002f escapes and URL-encoded %5C / %2F. */
const SEP = /(?:\\+u00(?:5[cC]|2[fF])|%(?:5[cC]|2[fF])|\\+\/?|\/)/.source;
/** One path segment: spaces allowed, never a separator/quote/colon/control char. */
const SEG = /[^\\\/:*?"<>|\r\n\t]+/.source;
/** A profile name: any letters, backslash-u four-hex escapes at any depth, and spaces, up to the next
 * separator, quote or control char (half a name is still a leak). */
const WIN_NAME = /(?:\\+u(?!00(?:5[cC]|2[fF]))[0-9A-Fa-f]{4}|(?!%(?:5[cC]|2[fF]))[^\\\/:*?"<>|\r\n\t])+/.source;
/** A unix account name: same escapes; ends at whitespace and punctuation too. */
const NIX_NAME = /(?:\\+u[0-9A-Fa-f]{4}|[^\s\\\/:*?"'<>|(),;[\]{}])+/.source;
/** Not after a word/base64 char, but allowed right after a JSON escape like \n. */
const LEFT = /(?:(?<![\w.+\/-])|(?<=\\[nrt]))/.source;

const HOME_RES = [
  new RegExp("(?:[A-Za-z]:|\\/mnt\\/[A-Za-z]|" + LEFT + "\\/[A-Za-z](?=\\/))" + SEP +
    "(?:Users|Documents and Settings)" + SEP + "(?!<)" + WIN_NAME, "gi"),
  new RegExp(/\\+(?:Users|Documents and Settings)\\+(?!<)/.source + WIN_NAME, "gi"),
  new RegExp(LEFT + /\/(?:home|Users)\/(?!<)/.source + NIX_NAME, "g"),
  /** \home\<name>: WSL seen from Windows (\\wsl$\Ubuntu\home\<name>). */
  new RegExp(/\\+home\\+(?!<)/.source + NIX_NAME, "g"),
];
/** A UNC server name (\\SERVER\share): the name goes, the backslashes stay; wsl$/localhost stay. */
const UNC_RE = /((?:(?<=["'\s=(,[])|^)\\{2,})(?!<|wsl\$|wsl\.localhost\b|localhost\b|Users\b|home\b)([A-Za-z][A-Za-z0-9.$-]{2,62})(?=\\+[^\\\s"'])/g;
const ANCHOR = /(?:<home>|(?:(?<![A-Za-z])|(?<=\\[nrt]))[A-Za-z]:|\/mnt\/[A-Za-z])/.source;
const RUNNER_RE = new RegExp(ANCHOR + "(?:" + SEP + SEG + ")*?" + SEP +
  /blender-bench-runner(?:(?!%(?:5[cC]|2[fF]))[^\\\/:*?"<>|\r\n\t])*/.source, "gi");
const REPO_RE = new RegExp(ANCHOR + "(?:" + SEP + SEG + ")*?" + SEP +
  /Blender-Bench(?:-[\w.-]+)?(?=\\|\/|[^\w.-]|$)/.source, "gi");
const DIR_RE = /(?<=[\\\/])(?:Telegram Desktop|OneDrive(?: - [^\\\/:*?"<>|\r\n\t]+)?|Dropbox|Google Drive|iCloud ?Drive)(?=\\|\/|"|'|\s|$)/gi;
/** Private, link-local and CGNAT/Tailscale IPv4; loopback stays. */
const IP_RE = /(?<![\d.])(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|169\.254(?:\.\d{1,3}){2}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d{1,3}){2})(?!\d|\.\d)/g;
/** Real-world TLDs only: Blender matmul ("mw@v.co", "R@Matrix.Rotation") must survive. */
const EMAIL_TLDS =
  "com|net|org|io|dev|ai|app|edu|gov|info|me|xyz|uk|de|fr|ru|ua|pl|eu|ca|au|nl|ch|se|jp|cn|us|tech|email|mail|lt|lv|ee|cz|sk" +
  "|by|kz|il|es|it|pt|br|mx|ar|tr|kr|in|no|dk|fi|at|be|ie|nz";
const EMAIL_RE = new RegExp(/(?<![\w.%+-])[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+/.source + "(?:" + EMAIL_TLDS + ")" +
  /(?![\w-]|\.\w)/.source, "gi");
/** Fields whose value is a machine name (metrics "runner" of a resumed run). */
const HOST_FIELD_SRC = /(\\*"(?:runner|hostname|runner_host|computer_name|machine_name)\\*"\s*:\s*\\*")(?!<)([^"\\]+)(?=\\*")/.source;

const MIN_TERM = 4;
const TERM_STOPLIST = new Set([
  "localhost", "local", "runner", "blender", "unknown", "none", "null", "true", "false", "home", "user", "users",
  "host", "server", "desktop", "laptop", "windows", "linux", "default", "admin", "test", "main",
]);

/** Usable hostname terms: long enough, not a common word, longest first. */
export function hostTerms(values: Iterable<unknown>): string[] {
  const out = new Set<string>();
  for (const value of values) {
    const term = String(value ?? "").trim();
    if (term.length < MIN_TERM || TERM_STOPLIST.has(term.toLowerCase())) continue;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(term)) continue;
    out.add(term);
  }
  return [...out].sort((a, b) => b.length - a.length || a.toLowerCase().localeCompare(b.toLowerCase()));
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^{}$()|[\]\\]/g, "\\$&");
}

function termRe(terms: string[]): RegExp | null {
  if (!terms.length) return null;
  return new RegExp(/(?:(?<![\w-])|(?<=\\[nrt]))/.source + "(?:" + terms.map(escapeRe).join("|") + ")" +
    /(?![\w-])/.source, "gi");
}

/** transcript_safety._standalone: the prefix starts a word or follows a JSON or URL escape (it also turns up inside base64). */
function standalone(prefix: string, body: string): RegExp {
  const starts = ["(?<![A-Za-z0-9_-]", "(?<=\\\\[nrt]", "(?<=\\\\u[0-9A-Fa-f]{4}", "(?<=%[0-9A-Fa-f]{2}"];
  return new RegExp(prefix + "(?:" + starts.map((s) => s + prefix + ")").join("|") + ")" + body, "g");
}

/** Credential shapes: transcript_safety._RAW_PATTERNS + _PATTERNS. */
const SECRET_RES: RegExp[] = [
  /sk-[A-Za-z0-9_-]{0,200}T3BlbkFJ[A-Za-z0-9_-]{8,}/g,
  /sk-or-v1-[A-Za-z0-9]{20,}/g,
  /sk-ant-[A-Za-z0-9_-]{20,}/g,
  /sk-(?:proj|svcacct|admin|None)-[A-Za-z0-9_-]{20,}/g,
  /sk-[A-Za-z0-9]{20,}/g,
  standalone("gh[pousr]_", "[A-Za-z0-9]{30,}"),
  standalone("github_pat_", "[A-Za-z0-9_]{40,}"),
  /(?:AKIA|ASIA)[0-9A-Z]{16}/g,
  standalone("xox[baprs]-", "[A-Za-z0-9-]{10,}"),
  standalone("xapp-", "[A-Za-z0-9-]{20,}"),
  standalone("hf_", "[A-Za-z0-9]{30,}"),
  standalone("gsk_", "[A-Za-z0-9]{40,}"),
  standalone("rpa_", "[A-Za-z0-9]{30,}"),
  standalone("r8_", "[A-Za-z0-9]{37}"),
  standalone("npm_", "[A-Za-z0-9]{36}"),
  standalone("lin_api_", "[A-Za-z0-9]{30,}"),
  standalone("sk_live_", "[A-Za-z0-9]{20,}"),
  standalone("rk_live_", "[A-Za-z0-9]{20,}"),
  standalone("xai-", "[A-Za-z0-9]{40,}"),
  standalone("glpat-", "[A-Za-z0-9_-]{20,}"),
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
  /AIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g,
  standalone("AQ\\.", "[A-Za-z0-9_-]{30,}"),
  standalone("GOCSPX-", "[A-Za-z0-9_-]{20,}"),
  /private_key_id\\*"\s*:\s*\\*"[0-9a-f]{40}/g,
  /refresh_token\\*"\s*:\s*\\*"1\/\/[0-9A-Za-z_-]{20,}/g,
  /ya29\.[0-9A-Za-z_-]{20,}/g,
  /Authorization"?\s*:\s*"?\s*Bearer\s+[A-Za-z0-9._-]{10,}/g,
];

/** One literal per SECRET_RES shape (case as written): a shape whose literal is absent cannot match. */
const SECRET_LITERALS = [
  ["T3BlbkFJ"], ["sk-or-v1-"], ["sk-ant-"], ["sk-proj-", "sk-svcacct-", "sk-admin-", "sk-None-"], ["sk-"],
  ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"], ["github_pat_"], ["AKIA", "ASIA"], ["xox"], ["xapp-"], ["hf_"], ["gsk_"], ["rpa_"], ["r8_"], ["npm_"],
  ["lin_api_"], ["sk_live_"], ["rk_live_"], ["xai-"], ["glpat-"], ["-----BEGIN"], ["AIza"], ["AQ."], ["GOCSPX-"],
  ["private_key_id"], ["refresh_token"],
  ["ya29."], ["Authorization"],
];
const SECRET_GATE = new RegExp(SECRET_LITERALS.flat().map(escapeRe).join("|"));

/** The credential replaced; a match spanning a JSON key and quotes keeps all but the token (valid JSON). */
function blankSecret(match: string): string {
  if (match.includes('"') || match.includes(":")) {
    const tail = /[A-Za-z0-9._\/+=-]+$/.exec(match);
    if (tail) return match.slice(0, tail.index) + "<secret>";
  }
  return "<secret>";
}

/** Just the variables read here (process.env by default). */
export type Env = Record<string, string | undefined>;

export type RedactOptions = { terms?: readonly string[]; secrets?: boolean };

type Hits = readonly string[] | RegExp;
type Replacer = string | ((match: string, ...groups: string[]) => string);

/**
 * The '"'-delimited stretches of text around each literal hit (hits: lowercase literals, or a global gate
 * regex); the whole text when toLowerCase() changed its length. Python _windows, mirrored.
 */
function windows(text: string, low: string, hits: Hits): [number, number][] {
  if (low.length !== text.length) {
    const found = hits instanceof RegExp ? new RegExp(hits.source).test(text) : hits.some((h) => low.includes(h));
    return found ? [[0, text.length]] : [];
  }
  const positions: number[] = [];
  if (!(hits instanceof RegExp)) {
    for (const needle of hits) {
      for (let at = low.indexOf(needle); at !== -1; at = low.indexOf(needle, at + needle.length)) positions.push(at);
    }
  } else {
    const gate = new RegExp(hits.source, "g");
    for (const m of text.matchAll(gate)) positions.push(m.index ?? 0);
  }
  positions.sort((a, b) => a - b);
  const spans: [number, number][] = [];
  for (const pos of positions) {
    if (spans.length && pos < spans[spans.length - 1][1]) continue;
    const b = text.indexOf('"', pos);
    spans.push([text.lastIndexOf('"', pos - 1) + 1, b === -1 ? text.length : b]);
  }
  return spans;
}

/**
 * re.replace applied only inside the windows around literal hits — equivalent to a full-text replace because
 * no rule here can match or look past a '"' (Python _windowed_sub). A line of base64 or code with no hit costs
 * a few indexOf calls instead of a regex pass, which is what keeps a 280 MB transcript cheap to serve.
 */
function windowedReplace(text: string, low: string, rules: [RegExp, Replacer][], hits: Hits): string {
  const spans = windows(text, low, hits);
  if (!spans.length) return text;
  let out = "";
  let last = 0;
  for (let [a, b] of spans) {
    a = Math.max(a, last);
    // Rules sharing one set of hits run in order inside the same windows: a placeholder never adds a '"'.
    let piece = text.slice(a, b);
    for (const [re, replacer] of rules) piece = piece.replace(re, replacer as never);
    out += text.slice(last, a) + piece;
    last = b;
  }
  return out + text.slice(last);
}

const HOME_HITS = ["users", "documents and settings", "/home/", "\\home"];
const DIR_HITS = ["telegram desktop", "onedrive", "dropbox", "google drive", "icloud"];
const IP_GATE = /(?:10|192\.168|172|169\.254|100)\.\d/g;
const HOST_FIELD_WORDS = ["runner", "hostname", "computer_name", "machine_name"];

/**
 * text with personal data replaced by placeholders: any user's profile path, UNC server names, the runner
 * package and repo roots, personal folders, private IPs, emails, host fields and known host terms; with
 * secrets, credential shapes too. Idempotent. Same order and rules as the Python redact_text.
 */
export function redactText(text: string, opts: RedactOptions = {}): string {
  let low = text.toLowerCase();
  const step = (re: RegExp | [RegExp, Replacer][], hits: Hits, replacer: Replacer = "") => {
    const next = windowedReplace(text, low, Array.isArray(re) ? re : [[re, replacer]], hits);
    if (next !== text) {
      text = next;
      low = text.toLowerCase();
    }
  };
  step(HOME_RES.map((re): [RegExp, Replacer] => [re, "<home>"]), HOME_HITS);
  step(UNC_RE, ["\\\\"], (_m, slashes: string) => slashes + "<host>");
  step(RUNNER_RE, ["blender-bench-runner"], "<runner>");
  step(REPO_RE, ["blender-bench"], "<repo>");
  step(DIR_RE, DIR_HITS, "<dir>");
  step(IP_RE, IP_GATE, "<ip>");
  step(EMAIL_RE, ["@"], "<email>");
  const hasField = HOST_FIELD_WORDS.some((w) => low.includes(w));
  const fieldValues = hasField ? Array.from(text.matchAll(new RegExp(HOST_FIELD_SRC, "g")), (m) => m[2]) : [];
  const found = hostTerms([...(opts.terms ?? []), ...fieldValues]);
  if (fieldValues.length) {
    text = text.replace(new RegExp(HOST_FIELD_SRC, "g"), (_m, prefix: string) => prefix + "<host>");
    low = text.toLowerCase();
  }
  const present = found.filter((t) => low.includes(t.toLowerCase()));
  const terms = termRe(present);
  if (terms) step(terms, present.map((t) => t.toLowerCase()), "<host>");
  if (opts.secrets && SECRET_GATE.test(text)) {
    SECRET_RES.forEach((re, i) => {
      if (SECRET_LITERALS[i].some((literal) => text.includes(literal))) text = text.replace(re, blankSecret);
    });
  }
  return text;
}

/** Changes whenever any rule does: keys cached redacted copies (lib/redactedFileCache). */
export const RULES_FINGERPRINT = (() => {
  const all = [...HOME_RES, UNC_RE, RUNNER_RE, REPO_RE, DIR_RE, IP_RE, EMAIL_RE, ...SECRET_RES]
    .map((re) => re.source + re.flags).join("\n") + HOST_FIELD_SRC + EMAIL_TLDS + [...TERM_STOPLIST].join(",");
  let hash = 2166136261;
  for (let i = 0; i < all.length; i++) hash = Math.imul(hash ^ all.charCodeAt(i), 16777619) >>> 0;
  return hash.toString(16) + ":" + all.length;
})();

/** Every string inside a parsed JSON value redacted (keys too), structure untouched. */
export function redactJsonValue<T>(value: T, opts: RedactOptions = {}): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return redactText(v, opts);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, item] of Object.entries(v)) out[redactText(k, opts)] = walk(item);
      return out;
    }
    return v;
  };
  return walk(value) as T;
}

/** Public serving redacts; the operator's local stack (BENCH_DEV=1) sees raw text. */
export function publicRedactionOn(env: Env = process.env): boolean {
  return env.BENCH_DEV !== "1";
}

/** Extra host/runner names to redact on this server (BENCH_REDACT_TERMS, comma or space separated). */
export function serverRedactTerms(env: Env = process.env): string[] {
  return hostTerms((env.BENCH_REDACT_TERMS ?? "").split(/[\s,]+/));
}

/** The serving-side redaction: full rules, secrets included, server terms; a no-op under BENCH_DEV. */
export function redactForPublic(text: string, env: Env = process.env): string {
  return publicRedactionOn(env) ? redactText(text, { terms: serverRedactTerms(env), secrets: true }) : text;
}

export function redactJsonForPublic<T>(value: T, env: Env = process.env): T {
  return publicRedactionOn(env) ? redactJsonValue(value, { terms: serverRedactTerms(env), secrets: true }) : value;
}
