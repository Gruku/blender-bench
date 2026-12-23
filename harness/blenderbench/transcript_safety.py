"""Pure helpers for the transcript publication gate.

Transcripts are a lossless record of a run: full prompts, tool calls, base64
images, and provider wire bodies. They ship to a public, unauthenticated site,
so every transcript passes a two-step gate at the publish boundary:

    sanitize (normalize_paths, in place)  ->  audit (scan_text, enforce)

The order is load-bearing: the auditor must see the exact bytes that ship,
after all transforms. Everything here is pure — no I/O — so it is fully
unit-testable; the filesystem side lives in cli.py.
"""

import re
from collections.abc import Mapping
from dataclasses import dataclass

REPO_PLACEHOLDER = "<repo>"
HOME_PLACEHOLDER = "<home>"

# Env var NAMEs matching this are treated as carrying a secret VALUE.
_SECRET_NAME_RE = re.compile(r"KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL", re.IGNORECASE)
_MIN_SECRET_LEN = 8

def _standalone(prefix: str, body: str) -> re.Pattern[str]:
    """'prefix' (fixed-width regex) then 'body', where the prefix starts a word or follows a JSON or URL escape.
    Prefixes also turn up by chance inside URL-safe base64. The check sits after the prefix because a leading
    lookbehind disables the fast literal search."""
    starts = ("(?<![A-Za-z0-9_-]", r"(?<=\\[nrt]", r"(?<=\\u[0-9A-Fa-f]{4}", "(?<=%[0-9A-Fa-f]{2}")
    return re.compile(prefix + "(?:" + "|".join(s + prefix + ")" for s in starts) + ")" + body)


# Known secret shapes. Every pattern is LENGTH-ANCHORED: a transcript carries
# ~450KB+ of base64 image payload, and an unanchored pattern would drown the
# report in false positives. Standard base64 has no '-' or '_', which is what
# keeps the prefixed patterns quiet.
_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("openrouter-key", re.compile(r"sk-or-v1-[A-Za-z0-9]{20,}")),
    ("anthropic-key", re.compile(r"sk-ant-[A-Za-z0-9_-]{20,}")),
    # OpenAI project / service-account / admin / legacy-user keys carry '-'
    # and '_'. Deliberately NOT left-anchored: scan_text reads raw JSONL, where
    # a key right after an escape (`\nsk-...`, `ésk-...`) follows a
    # letter. Encrypted reasoning is blanked before this runs instead.
    ("openai-project-key",
     re.compile(r"sk-(?:proj|svcacct|admin|None)-[A-Za-z0-9_-]{20,}")),
    # Legacy OpenAI keys -- and other providers' `sk-` keys.
    ("openai-key", re.compile(r"sk-[A-Za-z0-9]{20,}")),
    ("github-token", _standalone("gh[pousr]_", r"[A-Za-z0-9]{30,}")),
    ("github-fine-grained-token", _standalone("github_pat_", r"[A-Za-z0-9_]{40,}")),
    ("aws-access-key-id", re.compile(r"(?:AKIA|ASIA)[0-9A-Z]{16}")),
    ("slack-token", _standalone("xox[baprs]-", r"[A-Za-z0-9-]{10,}")),
    ("slack-app-token", _standalone("xapp-", r"[A-Za-z0-9-]{20,}")),
    ("huggingface-token", _standalone("hf_", r"[A-Za-z0-9]{30,}")),
    ("groq-key", _standalone("gsk_", r"[A-Za-z0-9]{40,}")),
    ("runpod-key", _standalone("rpa_", r"[A-Za-z0-9]{30,}")),
    ("replicate-token", _standalone("r8_", r"[A-Za-z0-9]{37}")),
    ("npm-token", _standalone("npm_", r"[A-Za-z0-9]{36}")),
    ("linear-key", _standalone("lin_api_", r"[A-Za-z0-9]{30,}")),
    ("stripe-key", _standalone("sk_live_", r"[A-Za-z0-9]{20,}")),
    ("stripe-restricted-key", _standalone("rk_live_", r"[A-Za-z0-9]{20,}")),
    ("xai-key", _standalone("xai-", r"[A-Za-z0-9]{40,}")),
    ("gitlab-token", _standalone("glpat-", r"[A-Za-z0-9_-]{20,}")),
    ("private-key", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
    # Google API keys (Gemini API, and every other Google Cloud API key) are
    # "AIza" + 35 URL-safe characters. Right-anchored: inside a base64 blob
    # the 40th character is almost always another key character, which keeps
    # the pattern quiet on images; left-anchoring would miss `\nAIza...`.
    ("google-api-key", re.compile(r"AIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])")),
    ("google-auth-key", _standalone(r"AQ\.", r"[A-Za-z0-9_-]{30,}")),
    ("google-client-secret", _standalone("GOCSPX-", r"[A-Za-z0-9_-]{20,}")),
    # A Google service-account key file (JSON). Its private key is caught by
    # "private-key" above; the key id is the other field unique to that file.
    ("google-service-account",
     re.compile(r'private_key_id\\*"\s*:\s*\\*"[0-9a-f]{40}')),
    # gcloud Application Default Credentials refresh token (the
    # application_default_credentials.json "refresh_token": "1//0..."),
    # plain or JSON-in-JSON escaped.
    ("google-refresh-token",
     re.compile(r'refresh_token\\*"\s*:\s*\\*"1//[0-9A-Za-z_-]{20,}')),
    # Google OAuth access tokens (Vertex AI calls carry one as a Bearer).
    ("google-oauth-token", re.compile(r"ya29\.[0-9A-Za-z_-]{20,}")),
    # Tolerates BOTH the plain header form (`Authorization: Bearer x`) and the
    # JSON-encoded form (`"Authorization": "Bearer x"`) that actually appears in
    # a JSONL transcript. Matching only the plain form matches the shape we never
    # ship — the same mistake as a path matcher that only knows forward slashes.
    ("authorization-bearer",
     re.compile(r"Authorization\"?\s*:\s*\"?\s*Bearer\s+[A-Za-z0-9._-]{10,}")),
)

# Every OpenAI key, of any generation or prefix, carries "T3BlbkFJ" (base64
# of "OpenAI"). This one runs on the RAW line, before encrypted reasoning is
# blanked: an 8-character marker in random base64 is ~1e-15 per position, so
# it cannot misfire on a blob, and a key can never hide inside a blanked one.
_RAW_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("openai-key-marker", re.compile(r"sk-[A-Za-z0-9_-]{0,200}T3BlbkFJ[A-Za-z0-9_-]{8,}")),
)

# Opaque encrypted reasoning (OpenAI `encrypted_content`, a Fernet token:
# URL-safe base64 starting "gAAAA") replayed in direct-OpenAI transcripts.
# Its '-' and '_' let unanchored patterns (github-token, `sk-`) hit by chance
# -- about once per 20 MB -- which would withhold clean transcripts at random.
# The value is blanked to same-length '*' before the shape patterns run, on
# the raw text (no parsing), in plain and JSON-in-JSON (`\"`) encodings.
_ENCRYPTED_BLOB_RE = re.compile(
    r'(encrypted_content\\*"\s*:\s*\\*")(gAAAA[A-Za-z0-9_=-]*)')

# Gemini thought signatures (direct-Google transcripts): opaque base64 the
# model needs back on later turns, keyed ``thought_signature`` in the stored
# turn and ``thoughtSignature`` on the wire. Same treatment as encrypted
# reasoning, for the same reasons; the value may be standard or URL-safe
# base64, so '-' and '_' could otherwise trip the shape patterns.
_THOUGHT_SIGNATURE_RE = re.compile(
    # The whole string value (up to its closing quote), so the marker -- which
    # has a ':' -- never matches again.
    r'(thought_?[Ss]ignature\\*"\s*:\s*\\*")([A-Za-z0-9+/_=-]{8,})(?=\\*")')


STRIPPED_ENCRYPTED = "stripped:encrypted-reasoning"
STRIPPED_SIGNATURE = "stripped:thought-signature"


def strip_encrypted_blobs(text: str) -> str:
    """``text`` with every encrypted-reasoning value and Gemini thought
    signature replaced by a short marker, for PUBLISHED transcripts only: the
    ciphertext is replayable by whoever holds the key, useless to readers,
    and a large share of a long run's bytes. JSON stays valid (only string
    contents change) and the markers never match again, so this is
    idempotent. Local transcripts keep the values: a resumed or replayed run
    needs them."""
    text = _ENCRYPTED_BLOB_RE.sub(
        lambda m: m.group(1) + STRIPPED_ENCRYPTED, text)
    return _THOUGHT_SIGNATURE_RE.sub(
        lambda m: m.group(1) + STRIPPED_SIGNATURE, text)


def blank_encrypted_blobs(line: str) -> str:
    """``line`` with every encrypted-reasoning value and thought signature
    replaced by '*' of the same length; everything else, and every offset,
    unchanged."""
    line = _ENCRYPTED_BLOB_RE.sub(
        lambda m: m.group(1) + "*" * len(m.group(2)), line)
    return _THOUGHT_SIGNATURE_RE.sub(
        lambda m: m.group(1) + "*" * len(m.group(2)), line)


KNOWN_VALUE_PATTERN = "known-secret-value"
UNREADABLE_PATTERN = "unreadable-transcript"

REPO_PATH_PATTERN = "repo-path"
HOME_PATH_PATTERN = "home-path"


@dataclass(frozen=True)
class Finding:
    """One suspected secret. Never carries the raw matched value."""

    line: int          # 1-indexed
    pattern: str       # pattern name
    excerpt: str       # redacted — safe to print, log, and ship in a marker

    def as_marker(self) -> dict:
        """The `transcript.withheld` marker payload. Shape is a contract."""
        return {
            "reason": ("privacy-scan" if self.pattern in PRIVACY_PATTERNS
                       else "secret-scan"),
            "pattern": self.pattern,
            "line": self.line,
            "excerpt": self.excerpt,
        }


def redact_excerpt(value: str) -> str:
    """Render a matched value as a safe excerpt: never reproduce the secret."""
    prefix = value[:4]
    return f"{prefix}...[redacted, {len(value)} chars]"


def _path_regex(path: str) -> re.Pattern[str] | None:
    """Match `path` in every encoding that appears in a JSONL transcript.

    Paths reach a transcript as forward-slash (`C:/Users/x`), raw backslash
    (`C:\\Users\\x`, inside an already-decoded string), JSON-escaped double
    backslash (`C:\\\\Users\\\\x`, the raw file bytes of any backslash path) —
    and, empirically, QUADRUPLE backslash: a Blender error string carrying a
    path gets JSON-encoded into a tool result, which is JSON-encoded again into
    the transcript line, doubling the escaping each time. Matching one form is
    how the original path leak hid; matching three would still have missed the
    real leak in the one clean run on disk.

    So the separator is any run of backslashes (or a slash), which covers every
    nesting depth rather than the depths we happened to think of. Matching is
    per-segment, so mixed forms in a single path (`C:\\Users/exampleuser`) work too.
    IGNORECASE covers drive-letter case, and is simply correct besides —
    Windows paths are case-insensitive throughout.
    """
    path = path.strip().rstrip("/\\")
    if not path:
        return None
    segments = [seg for seg in re.split(r"[/\\]+", path) if seg]
    if not segments:
        return None
    # separator: '/', or any run of backslashes (raw, JSON-escaped, or
    # double-JSON-escaped — see the docstring).
    sep = r"(?:/|\\+)"
    body = sep.join(re.escape(seg) for seg in segments)
    return re.compile(body, re.IGNORECASE)


def normalize_paths(text: str, repo_root: str, home: str) -> str:
    """Replace local filesystem paths with stable placeholders.

    ORDER IS LOAD-BEARING: the repo root lives inside the home dir, so the repo
    rule must fire first. Reversed, the home rule would rewrite every repo path
    into `<home>\\Files\\Projects\\...` and leak the layout anyway.

    Idempotent: placeholders contain no path, so a second pass is a no-op.
    """
    for raw, placeholder in ((repo_root, REPO_PLACEHOLDER),
                             (home, HOME_PLACEHOLDER)):
        regex = _path_regex(raw)
        if regex is not None:
            # lambda, not a string: sub() would treat backslashes in the
            # replacement as escapes.
            text = regex.sub(lambda _m, p=placeholder: p, text)
    return text


def path_patterns(repo_root: str, home: str) -> list[tuple[str, re.Pattern[str]]]:
    """Named matchers for the local paths that must never ship, in any encoding.

    This is `normalize_paths`' matching half, exposed for auditors of channels
    that sanitize differently — renders strip whole PNG chunks rather than
    rewriting text, but a leaked path looks the same in both. One matcher, one
    set of encodings, one place to fix: reimplementing it per channel is how
    each of these leaks got its own blind spot in the first place.

    Repo first, then home, mirroring `normalize_paths`' precedence, so the most
    specific match is the one reported.
    """
    named = ((REPO_PATH_PATTERN, repo_root), (HOME_PATH_PATTERN, home))
    return [(name, regex) for name, raw in named
            if (regex := _path_regex(raw)) is not None]


# --- generic privacy redaction ------------------------------------------------
#
# normalize_paths only knows the paths of the PC that runs the publish. Runs made
# on a runner carry THAT machine's user name, package folder and hostname, and
# metrics.json / capture files carry the same tracebacks -- the leak the live
# site shipped. So the redaction below matches the SHAPE of personal data, for
# any user name, in every escaping depth a JSONL line can hold. One rule set,
# mirrored in apps/web/lib/redact.ts and pinned by the shared fixture
# apps/web/lib/__fixtures__/redactionCases.json (both suites run it).

RUNNER_PLACEHOLDER = "<runner>"
DIR_PLACEHOLDER = "<dir>"
IP_PLACEHOLDER = "<ip>"
HOST_PLACEHOLDER = "<host>"
EMAIL_PLACEHOLDER = "<email>"
SECRET_PLACEHOLDER = "<secret>"
USER_PLACEHOLDER = "<user>"  # hand-scrubbed on the VPS; recognised, never emitted

PLACEHOLDERS = (HOME_PLACEHOLDER, REPO_PLACEHOLDER, RUNNER_PLACEHOLDER,
                DIR_PLACEHOLDER, USER_PLACEHOLDER, IP_PLACEHOLDER,
                HOST_PLACEHOLDER, EMAIL_PLACEHOLDER, SECRET_PLACEHOLDER)

# A separator at any escaping depth: '/', a run of backslashes (raw, JSON,
# JSON-in-JSON, ...), a JSON-escaped slash, the backslash-u 005c / 002f escapes
# and URL-encoded %5C / %2F.
_SEP = r"(?:\\+u00(?:5[cC]|2[fF])|%(?:5[cC]|2[fF])|\\+/?|/)"
# One Windows path segment. Spaces allowed ("Telegram Desktop"); never a
# separator, a quote, a drive colon or a control character, so a match cannot
# leave the string it started in.
_SEG = r'[^\\/:*?"<>|\r\n\t]+'
# A user-profile name: any letters (Cyrillic, accents...), backslash-u four-hex
# escapes at any depth (json.dumps writes non-ASCII names that way), and
# spaces, up to the next separator, quote or control character. Swallowing
# prose after a bare "C:\Users\John Smith" is the safe side: half a name is
# still a leak.
_NAME_CH = (r'(?:\\+u(?!00(?:5[cC]|2[fF]))[0-9A-Fa-f]{4}'
            r'|(?!%(?:5[cC]|2[fF]))[^\\/:*?"<>|\r\n\t])')
_WIN_NAME = _NAME_CH + "+"
# A unix account name: same escapes; ends at whitespace and punctuation too.
_NIX_NAME = r'''(?:\\+u[0-9A-Fa-f]{4}|[^\s\\/:*?"'<>|(),;\[\]{}])+'''
# Not after a base64/word character (images in old transcripts), but allowed
# right after a JSON escape such as "\n".
_LEFT = r"(?:(?<![\w.+/-])|(?<=\\[nrt]))"

_HOME_RES: tuple[re.Pattern[str], ...] = (
    # C:\Users\<name>, any drive, any depth; also git-bash /c/Users and WSL.
    re.compile(r"(?:[A-Za-z]:|/mnt/[A-Za-z]|" + _LEFT + r"/[A-Za-z](?=/))"
               + _SEP + r"(?:Users|Documents and Settings)" + _SEP
               + r"(?!<)" + _WIN_NAME, re.IGNORECASE),
    # Drive-less \Users\<name> (backslashes only: "/users/x" is a URL path).
    re.compile(r"\\+(?:Users|Documents and Settings)\\+(?!<)" + _WIN_NAME,
               re.IGNORECASE),
    # /home/<name>, /Users/<name> (case-sensitive: "/users/" is a URL path).
    re.compile(_LEFT + r"/(?:home|Users)/(?!<)" + _NIX_NAME),
    # \home\<name> (WSL seen from Windows: \\wsl$\Ubuntu\home\<name>).
    re.compile(r"\\+home\\+(?!<)" + _NIX_NAME),
)
# A UNC server name (\\SERVER\share, any escaping depth): the machine name goes,
# the backslashes stay. wsl$ / wsl.localhost / localhost are not personal.
_UNC_RE = re.compile(
    r"""((?:(?<=["'\s=(,\[])|^)\\{2,})(?!<|wsl\$|wsl\.localhost\b|localhost\b"""
    r"""|Users\b|home\b)([A-Za-z][A-Za-z0-9.$-]{2,62})(?=\\+[^\\\s"'])""")
# Path anchors a package/repo root can start from once homes are placeholders.
_ANCHOR = r"(?:<home>|(?:(?<![A-Za-z])|(?<=\\[nrt]))[A-Za-z]:|/mnt/[A-Za-z])"
# The runner package folder (Telegram downloads add " (1)" etc.), any parents.
_RUNNER_RE = re.compile(
    _ANCHOR + r"(?:" + _SEP + _SEG + r")*?" + _SEP
    + r"blender-bench-runner(?:(?!%(?:5[cC]|2[fF]))[^\\/:*?\"<>|\r\n\t])*",
    re.IGNORECASE)
# Any checkout of this repo (worktree siblings too), any parents.
_REPO_RE = re.compile(
    _ANCHOR + r"(?:" + _SEP + _SEG + r")*?" + _SEP
    + r"Blender-Bench(?:-[\w.-]+)?(?=\\|/|[^\w.-]|$)", re.IGNORECASE)
# Folder names that identify a person or employer wherever they sit in a path.
_DIR_RE = re.compile(
    r"(?<=[\\/])(?:Telegram Desktop|OneDrive(?: - [^\\/:*?\"<>|\r\n\t]+)?"
    r"|Dropbox|Google Drive|iCloud ?Drive)(?=\\|/|\"|'|\s|$)", re.IGNORECASE)
# Private, link-local and CGNAT/Tailscale IPv4. Loopback stays (127.0.0.1:9876
# is the MCP port, not personal).
_IP_RE = re.compile(
    r"(?<![\d.])(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}"
    r"|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|169\.254(?:\.\d{1,3}){2}"
    r"|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d{1,3}){2})(?!\d|\.\d)")
# Emails with a real-world TLD only: Blender code is full of matmul like
# "mw@v.co" and "R@Matrix.Rotation", which an RFC-shaped matcher would eat.
_EMAIL_TLDS = ("com|net|org|io|dev|ai|app|edu|gov|info|me|xyz|uk|de|fr|ru|ua"
               "|pl|eu|ca|au|nl|ch|se|jp|cn|us|tech|email|mail|lt|lv|ee|cz|sk"
               "|by|kz|il|es|it|pt|br|mx|ar|tr|kr|in|no|dk|fi|at|be|ie|nz")
_EMAIL_RE = re.compile(
    r"(?<![\w.%+-])[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+(?:" + _EMAIL_TLDS
    + r")(?![\w-]|\.\w)", re.IGNORECASE)
# Fields whose value is a machine name (metrics "runner" of a resumed run).
_HOST_FIELD_RE = re.compile(
    r'(\\*"(?:runner|hostname|runner_host|computer_name|machine_name)'
    r'\\*"\s*:\s*\\*")(?!<)([^"\\]+)(?=\\*")')
# Literal hits (see _windowed_sub): a string without one cannot match.
_HOME_WORDS = ("users", "documents and settings", "/home/", "\\home")
_DIR_WORDS = ("telegram desktop", "onedrive", "dropbox", "google drive", "icloud")
_HOST_FIELD_WORDS = ("runner", "hostname", "computer_name", "machine_name")
_IP_GATE = re.compile(r"(?:10|192\.168|172|169\.254|100)\.\d")

# Hostname terms shorter than this, or in this list, are never redacted as
# words: a host called "blender" must not erase the transcript.
_MIN_TERM = 4
_TERM_STOPLIST = frozenset({
    "localhost", "local", "runner", "blender", "unknown", "none", "null",
    "true", "false", "home", "user", "users", "host", "server", "desktop",
    "laptop", "windows", "linux", "default", "admin", "test", "main",
})


def host_terms(values) -> list[str]:
    """Usable hostname/identity terms from 'values': stripped, long enough,
    not a common word; longest first so a longer name wins over its prefix."""
    out: set[str] = set()
    for value in values:
        term = str(value or "").strip()
        if len(term) < _MIN_TERM or term.lower() in _TERM_STOPLIST:
            continue
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", term):
            continue
        out.add(term)
    return sorted(out, key=lambda t: (-len(t), t.lower()))


def host_field_values(text: str) -> list[str]:
    """Machine names recorded in '"runner": "..."'-style fields of 'text'
    (a resumed run stores the host it resumed on)."""
    return [m.group(2) for m in _HOST_FIELD_RE.finditer(text)]


def _term_re(terms: list[str]) -> re.Pattern[str] | None:
    if not terms:
        return None
    alt = "|".join(re.escape(t) for t in terms)
    return re.compile(r"(?:(?<![\w-])|(?<=\\[nrt]))(?:" + alt + r")(?![\w-])",
                      re.IGNORECASE)


def _windowed_sub(regex: re.Pattern[str], text: str, hits, placeholder,
                  kind: str, counts: dict[str, int], low: str | None = None,
                  ) -> str:
    """regex.sub(placeholder) applied only to the stretches of 'text' between
    the '"' before and the '"' after each hit ('hits': lowercase literals, or
    a compiled gate regex). Equivalent to a full-text sub because no rule here
    can match a '"' or look past one: path segments, names, IPs, emails and
    host terms all exclude it, and every lookbehind treats a '"' like the
    start of the text. Falls back to the full text when lower() changes length
    (a few Unicode letters), which would misalign the indexes. 'low' is
    text.lower() when the caller already has it (lower() dominates the cost).
    'placeholder' may be a function of the match (to keep part of it)."""
    if low is None:
        low = text.lower()
    spans = _windows(text, hits, low)
    if not spans:
        return text

    def repl(m):
        counts[kind] = counts.get(kind, 0) + 1
        return placeholder(m) if callable(placeholder) else placeholder
    out: list[str] = []
    last = 0
    for a, b in spans:
        a = max(a, last)
        out.append(text[last:a])
        out.append(regex.sub(repl, text[a:b]))
        last = b
    out.append(text[last:])
    return "".join(out)


def _windows(text: str, hits, low: str) -> list[tuple[int, int]]:
    """The '"'-delimited stretches of 'text' around each literal hit (see
    _windowed_sub); the whole text when lower() changed its length."""
    if len(low) != len(text):
        found = (any(h in low for h in hits) if isinstance(hits, tuple)
                 else hits.search(text))
        return [(0, len(text))] if found else []
    if isinstance(hits, tuple):
        positions = []
        for needle in hits:
            start = low.find(needle)
            while start != -1:
                positions.append(start)
                start = low.find(needle, start + len(needle))
    else:
        positions = [m.start() for m in hits.finditer(text)]
    spans: list[tuple[int, int]] = []
    for pos in sorted(positions):
        if spans and pos < spans[-1][1]:
            continue
        a = text.rfind('"', 0, pos) + 1
        b = text.find('"', pos)
        spans.append((a, len(text) if b == -1 else b))
    return spans


def _windowed_search(regex: re.Pattern[str], text: str, hits, low: str):
    """regex.search over the windows of _windows; the first match or None."""
    for a, b in _windows(text, hits, low):
        match = regex.search(text, a, b)
        if match:
            return match
    return None


def redact_text_counted(text: str, *, terms=(), repo_root: str = "",
                        home: str = "", secrets: bool = False,
                        known: list[str] | None = None,
                        ) -> tuple[str, dict[str, int]]:
    """'text' with personal data replaced by placeholders, plus how many of
    each kind were replaced. Idempotent: placeholders never match again.

    Order: this PC's exact paths, then every user profile (any name), then the
    runner package and repo roots now anchored on <home> or a drive, then
    named folders, IPs, emails, host fields and host terms. 'secrets' also
    blanks credential shapes and 'known' values (for files that cannot be
    withheld, e.g. metrics.json); transcripts keep them so the audit can
    withhold the whole file instead.
    """
    counts: dict[str, int] = {}

    def sub(regex: re.Pattern[str], placeholder: str, kind: str,
            value: str) -> str:
        def repl(_m):
            counts[kind] = counts.get(kind, 0) + 1
            return placeholder
        return regex.sub(repl, value)

    if repo_root or home:
        before = text
        text = normalize_paths(text, repo_root, home)
        if text != before:
            counts["local-path"] = counts.get("local-path", 0) + 1
    # Each regex runs only inside the JSON string(s) holding a literal hit:
    # published transcripts run to ~1 GB, mostly base64 and code that none of
    # these can match. No rule can match across a '"' (see _windowed_sub).
    low = text.lower()
    steps = [(regex, _HOME_WORDS, HOME_PLACEHOLDER, "home") for regex in _HOME_RES]
    steps += [
        (_UNC_RE, ("\\\\",), lambda m: m.group(1) + HOST_PLACEHOLDER, "host"),
        (_RUNNER_RE, ("blender-bench-runner",), RUNNER_PLACEHOLDER, "runner"),
        (_REPO_RE, ("blender-bench",), REPO_PLACEHOLDER, "repo"),
        (_DIR_RE, _DIR_WORDS, DIR_PLACEHOLDER, "dir"),
        (_IP_RE, _IP_GATE, IP_PLACEHOLDER, "ip"),
        (_EMAIL_RE, ("@",), EMAIL_PLACEHOLDER, "email"),
    ]
    for regex, hits, placeholder, kind in steps:
        before = text
        text = _windowed_sub(regex, text, hits, placeholder, kind, counts, low)
        if text is not before:
            low = text.lower()
    fields = (host_field_values(text)
              if any(w in low for w in _HOST_FIELD_WORDS) else [])
    found = host_terms([*terms, *fields])

    def host_field(m):
        counts["host"] = counts.get("host", 0) + 1
        return m.group(1) + HOST_PLACEHOLDER
    if fields:
        text = _HOST_FIELD_RE.sub(host_field, text)
    present = [t for t in found if t.lower() in low]
    term_re = _term_re(present)
    if term_re is not None:
        text = _windowed_sub(term_re, text, tuple(t.lower() for t in present),
                             HOST_PLACEHOLDER, "host", counts,
                             low if not fields else None)
    if secrets:
        for value in known or []:
            text = sub(re.compile(re.escape(value)), SECRET_PLACEHOLDER,
                       "secret", text)
        for _name, regex in _RAW_PATTERNS + _PATTERNS:
            text = regex.sub(lambda m: _blank_secret(m.group(0), counts), text)
    return text, counts


_TOKEN_TAIL_RE = re.compile(r"[A-Za-z0-9._/+=-]+$")


def _blank_secret(match: str, counts: dict[str, int]) -> str:
    """The credential in 'match' replaced by <secret>. A match that spans a
    JSON key and quotes ('"Authorization": "Bearer x', 'refresh_token": "1//')
    keeps everything but the token itself, so the file stays valid JSON."""
    counts["secret"] = counts.get("secret", 0) + 1
    if '"' in match or ":" in match:
        tail = _TOKEN_TAIL_RE.search(match)
        if tail:
            return match[:tail.start()] + SECRET_PLACEHOLDER
    return SECRET_PLACEHOLDER


def redact_text(text: str, **kwargs) -> str:
    """redact_text_counted without the counts."""
    return redact_text_counted(text, **kwargs)[0]


# The audit's own matchers: deliberately LOOSER than the sanitizer's (no drive
# needed, any separator run), so a sanitizer gap is caught, not mirrored.
_AUDIT_RES: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("user-profile-path", re.compile(
        r"(?:[A-Za-z]:" + _SEP + r"|\\+u005[cC]|%5[cC]|\\+)"
        r"(?:Users|Documents and Settings)" + _SEP
        + r"(?!<)(?:\\+u[0-9A-Fa-f]{4}|[^\s\\/\"'<>|:*?%])", re.IGNORECASE)),
    ("home-path", re.compile(
        r"(?:" + _LEFT + r"/(?:home|Users)/|\\+home\\+)(?!<)"
        r"""(?:\\+u[0-9A-Fa-f]{4}|[^\s\\/:*?"'<>|(),;\[\]{}])""")),
    # The tail of a name the sanitizer cut short: "<home>" straight into a
    # letter, an escape, or " Surname".
    ("home-tail", re.compile(
        r"<home>(?:[^\W\d_]|\\+u(?!00(?:5[cC]|2[fF]))[0-9A-Fa-f]{4}| [A-Z])")),
    ("unc-host", _UNC_RE),
    ("personal-folder", re.compile(r"(?<=[\\/])(?:Telegram Desktop|OneDrive - )",
                                   re.IGNORECASE)),
    ("private-ip", _IP_RE),
    ("email", _EMAIL_RE),
)


# Every pattern name privacy_findings can report (the withheld marker's reason).
PRIVACY_PATTERNS = frozenset(
    [name for name, _regex in _AUDIT_RES] + ["hostname", "hostname-field"])


def privacy_findings(text: str, terms=(), *, binary: bool = False,
                     ) -> list[Finding]:
    """Personal data left in 'text' after sanitizing, at most one finding per
    (line, pattern). Excerpts never carry the value, not even a prefix: four
    letters of a user name are a leak. 'binary' (raw image/LOD bytes as
    latin-1) skips the email matcher, the one shape random compressed bytes
    can hit by chance (~1 in 500 MB)."""
    checks = [(n, r) for n, r in _AUDIT_RES if not (binary and n == "email")]
    usable = host_terms(terms)
    term_re = _term_re(usable)
    if term_re is not None:
        checks.append(("hostname", term_re))
    hits = {
        "user-profile-path": ("users", "documents and settings"),
        "home-path": ("/home/", "/users/", "\\home"),
        "home-tail": ("<home>",),
        "unc-host": ("\\\\",),
        "personal-folder": ("telegram desktop", "onedrive - "),
        "private-ip": _IP_GATE,
        "email": ("@",),
        "hostname": tuple(t.lower() for t in usable),
    }
    findings: list[Finding] = []
    for lineno, line in enumerate(text.splitlines(), start=1):
        low = line.lower()
        for name, regex in checks:
            match = _windowed_search(regex, line, hits[name], low)
            if match:
                findings.append(Finding(lineno, name,
                                        f"[{name}, {len(match.group(0))} chars]"))
        if not any(w in low for w in _HOST_FIELD_WORDS):
            continue
        for m in _HOST_FIELD_RE.finditer(line):
            if host_terms([m.group(2)]):
                findings.append(Finding(
                    lineno, "hostname-field",
                    f"[hostname-field, {len(m.group(2))} chars]"))
                break
    return findings


def known_secret_values(env: Mapping[str, str]) -> list[str]:
    """Every env value whose var NAME looks secret-ish and is long enough.

    Longest first, so the most specific value is reported when several overlap.
    """
    values: set[str] = set()
    for name, value in env.items():
        if not value or len(value) < _MIN_SECRET_LEN:
            continue
        if _SECRET_NAME_RE.search(name):
            values.add(value)
    return sorted(values, key=lambda v: (-len(v), v))


def scan_text(text: str, known: list[str]) -> list[Finding]:
    """Scan RAW TEXT for secrets. Never parse — parsing skips what it can't read.

    A parse-then-walk auditor silently ignores any line it fails to decode and
    any field it doesn't know to look at. That is exactly how the path leak got
    through. Raw bytes can't hide from a raw scan.

    At most one finding per (line, pattern) — a single line matching a pattern
    fifty times is one problem, not fifty.
    """
    findings: list[Finding] = []
    for lineno, line in enumerate(text.splitlines(), start=1):
        for value in known:
            if value in line:
                findings.append(Finding(lineno, KNOWN_VALUE_PATTERN,
                                        redact_excerpt(value)))
                break
        for name, regex in _RAW_PATTERNS:
            match = regex.search(line)
            if match:
                findings.append(Finding(lineno, name,
                                        redact_excerpt(match.group(0))))
        blanked = blank_encrypted_blobs(line)
        for name, regex in _PATTERNS:
            match = regex.search(blanked)
            if match:
                findings.append(Finding(lineno, name,
                                        redact_excerpt(match.group(0))))
    return findings
