import base64
import random

import pytest

from blenderbench.transcript_safety import (
    Finding,
    known_secret_values,
    normalize_paths,
    redact_excerpt,
    scan_text,
)

REPO = r"C:\Users\exampleuser\Files\Projects\Blender-Bench"
HOME = r"C:\Users\exampleuser"


def _norm(text: str) -> str:
    return normalize_paths(text, REPO, HOME)


# --- normalize_paths: the three encodings -----------------------------------

def test_normalize_forward_slash_form():
    assert _norm("open C:/Users/exampleuser/Files/Projects/Blender-Bench/runs/a.png") \
        == "open <repo>/runs/a.png"


def test_normalize_raw_backslash_form():
    assert _norm(r"open C:\Users\exampleuser\Files\Projects\Blender-Bench\runs\a.png") \
        == r"open <repo>\runs\a.png"


def test_normalize_json_escaped_double_backslash_form():
    """The form the original audit grep missed — and where the real leak was."""
    raw = '{"path": "C:\\\\Users\\\\exampleuser\\\\Files\\\\Projects\\\\Blender-Bench\\\\x"}'
    assert "Blender-Bench" not in _norm(raw)
    assert "<repo>" in _norm(raw)


def test_normalize_quadruple_backslash_form():
    """Verbatim from the one real clean run on disk (smoke-cube, line 11).

    A Blender error carrying a path is JSON-encoded into a tool result, which
    is JSON-encoded again into the transcript line — doubling the escaping.
    A normalizer that stops at the double-backslash form leaks this.
    """
    raw = ('{"error": "Communication error with Blender: Error: Cannot open '
           r'file C:\\\\Users\\\\exampleuser\\\\Files\\\\Projects\\\\Blender-Bench'
           r'\\\\harness\\\\tmp\\\\cube_2m_scene.blend for writing"}')
    out = _norm(raw)
    assert "exampleuser" not in out
    assert "Blender-Bench" not in out
    assert "<repo>" in out


def test_normalize_handles_arbitrary_escape_depth():
    for depth in (1, 2, 4, 8):
        sep = "\\" * depth
        path = sep.join(["C:", "Users", "exampleuser", "Files", "Projects",
                         "Blender-Bench", "x"])
        assert "exampleuser" not in _norm(path), f"leaked at escape depth {depth}"


def test_normalize_handles_mixed_separators_in_one_path():
    assert "<repo>" in _norm(r"C:\Users\exampleuser/Files\\Projects/Blender-Bench")


def test_normalize_is_drive_letter_case_insensitive():
    assert "<repo>" in _norm(r"c:\users\exampleuser\files\projects\blender-bench\z")


# --- normalize_paths: ordering ----------------------------------------------

def test_repo_is_replaced_before_home():
    """Repo lives INSIDE home. Home-first would mangle repo paths."""
    out = _norm(r"C:\Users\exampleuser\Files\Projects\Blender-Bench\harness")
    assert out == r"<repo>\harness"
    assert "<home>" not in out


def test_home_still_replaced_outside_the_repo():
    out = _norm(r"C:\Users\exampleuser\Desktop\notes.txt")
    assert out == r"<home>\Desktop\notes.txt"


def test_both_paths_in_one_line_each_get_their_own_placeholder():
    out = _norm(r"A=C:\Users\exampleuser\Files\Projects\Blender-Bench B=C:\Users\exampleuser\tmp")
    assert out == r"A=<repo> B=<home>\tmp"


# --- normalize_paths: idempotency -------------------------------------------

def test_normalize_is_idempotent():
    text = (r'{"a": "C:\\Users\\exampleuser\\Files\\Projects\\Blender-Bench\\r", '
            r'"b": "C:/Users/exampleuser/x", "c": "C:\Users\exampleuser\y"}')
    once = _norm(text)
    assert _norm(once) == once


def test_normalize_leaves_unrelated_text_alone():
    text = '{"msg": "hello world", "n": 3}'
    assert _norm(text) == text


def test_normalize_tolerates_empty_roots():
    assert normalize_paths("anything", "", "") == "anything"


# --- known_secret_values -----------------------------------------------------

def test_known_secret_values_picks_secretish_names():
    env = {
        "OPENROUTER_API_KEY": "fake-openrouter-key",
        "GITHUB_TOKEN": "fake-github-token",
        "MY_SECRET": "supersecretvalue",
        "DB_PASSWORD": "hunter2hunter2",
        "AWS_CREDENTIAL_FILE": "somelongvalue",
        "PATH": "C:/windows/system32",
        "HOME": "C:/Users/exampleuser",
    }
    values = known_secret_values(env)
    assert "fake-openrouter-key" in values
    assert "fake-github-token" in values
    assert "supersecretvalue" in values
    assert "hunter2hunter2" in values
    assert "somelongvalue" in values
    assert "C:/windows/system32" not in values


def test_known_secret_values_is_case_insensitive_on_names():
    assert known_secret_values({"my_api_key": "abcdefghijkl"}) == ["abcdefghijkl"]


def test_known_secret_values_skips_short_values():
    # Short values would match everywhere; the length floor is the guard.
    assert known_secret_values({"API_KEY": "short"}) == []


def test_known_secret_values_skips_empty_values():
    assert known_secret_values({"API_KEY": ""}) == []


def test_known_secret_values_longest_first():
    env = {"A_KEY": "aaaaaaaaaa", "B_KEY": "bbbbbbbbbbbbbbbbbbbb"}
    assert known_secret_values(env) == ["bbbbbbbbbbbbbbbbbbbb", "aaaaaaaaaa"]


# --- scan_text: every pattern ------------------------------------------------

FAKE = {
    "openrouter-key": "sk-or-v1-" + "0" * 40,
    "openai-key": "sk-" + "0" * 32,
    "github-token": "ghp_" + "0" * 36,
    "aws-access-key-id": "AKIA" + "0" * 16,
    "slack-token": "xoxb-" + "0" * 16,
    "private-key": "-----BEGIN RSA " + "PRIVATE KEY-----",
    "authorization-bearer": "Authorization: Bearer abcdef0123456789",
    "google-auth-key": "AQ." + "0" * 50,
    "google-client-secret": "GOCSPX-" + "0" * 28,
    "gitlab-token": "glpat-" + "0" * 20,
    "huggingface-token": "hf_" + "0" * 34,
    "xai-key": "xai-" + "0" * 80,
    "groq-key": "gsk_" + "0" * 52,
    "runpod-key": "rpa_" + "0" * 42,
    "replicate-token": "r8_" + "0" * 37,
    "linear-key": "lin_api_" + "0" * 40,
    "npm-token": "npm_" + "0" * 36,
    "stripe-key": "sk_live_" + "0" * 24,
}


@pytest.mark.parametrize("sample", ["github_pat_" + "0" * 60, "ghr_" + "0" * 36, "ASIA" + "0" * 16, "xapp-" + "0" * 30])
def test_scan_detects_other_forms_of_known_providers(sample):
    assert scan_text(sample, [])


def test_scan_detects_each_known_pattern():
    for name, sample in FAKE.items():
        found = {f.pattern for f in scan_text(f'{{"v": "{sample}"}}', [])}
        assert name in found, f"{name} not detected in {sample!r}"


@pytest.mark.parametrize("prefix", ["ghp_", "github_pat_", "xoxb-", "xapp-", "AQ.", "GOCSPX-", "hf_", "gsk_", "rpa_", "r8_", "npm_",
                                    "lin_api_", "sk_live_", "rk_live_", "xai-", "glpat-"])
def test_short_prefixes_count_as_keys_only_at_the_start_of_a_word(prefix):
    key = prefix + "0" * 60
    assert scan_text(f'"{key}"', [])
    for escape in (chr(92) + "n", chr(92) + "u" + "003d", "%3D"):
        assert scan_text("text" + escape + key, []), escape
    assert scan_text('"Zq3' + key + '"', []) == []


def test_scan_detects_bearer_header_as_json_encoded():
    """The shape an Authorization header ACTUALLY takes in a JSONL transcript.

    Headers reach a transcript as a JSON object, so the text on disk is
    `"Authorization": "Bearer x"` — a quote and colon between the name and the
    scheme. A pattern written for the plain `Authorization: Bearer x` form
    matches only the shape we never ship, and stays green against a sample
    wrapped as a JSON *value*. Pin both encodings.
    """
    import json
    secret = "abcdef0123456789xyz"
    on_disk = json.dumps({"request": {"headers": {"Authorization": f"Bearer {secret}"}}})
    found = {f.pattern for f in scan_text(on_disk, [])}
    assert "authorization-bearer" in found, f"missed bearer header in {on_disk!r}"

    plain = f"Authorization: Bearer {secret}"
    assert "authorization-bearer" in {f.pattern for f in scan_text(plain, [])}


def test_scan_detects_known_env_value():
    secret = "not-a-recognizable-shape-but-still-secret"
    findings = scan_text(f'{{"header": "{secret}"}}', [secret])
    assert [f.pattern for f in findings] == ["known-secret-value"]


def test_scan_reports_1_indexed_line_numbers():
    text = "clean\nclean\n" + FAKE["aws-access-key-id"] + "\n"
    assert [f.line for f in scan_text(text, [])] == [3]


def test_scan_reports_at_most_one_finding_per_line_per_pattern():
    key = FAKE["aws-access-key-id"]
    findings = scan_text(f"{key} {key} {key}", [])
    assert len(findings) == 1


def test_scan_clean_text_yields_nothing():
    assert scan_text('{"type": "tool_call", "name": "get_objects"}', []) == []


def test_scan_empty_text_yields_nothing():
    assert scan_text("", ["whatever-secret"]) == []


# --- scan_text: false positives ----------------------------------------------

def _base64_blob(nbytes: int) -> str:
    # Deterministic: a flaky security test is worse than no test.
    rng = random.Random(1337)
    return base64.b64encode(bytes(rng.randrange(256) for _ in range(nbytes))).decode()


def test_large_base64_image_payload_does_not_trip_the_scanner():
    """~450KB of base64 rides in every transcript. It must stay quiet."""
    blob = _base64_blob(340_000)  # ~453KB encoded
    assert len(blob) > 450_000
    line = '{"type":"image","data":"data:image/png;base64,' + blob + '"}'
    assert scan_text(line, []) == []


def test_ordinary_transcript_prose_does_not_trip_the_scanner():
    text = "\n".join([
        '{"type":"assistant","content":"I will add a cube, then a task-key."}',
        '{"type":"tool_result","content":"Error: object not found"}',
        '{"type":"meta","note":"sk-something short","auth":"Bearer x"}',
    ])
    assert scan_text(text, []) == []


# --- redaction: the raw secret never reaches output --------------------------

def test_redact_excerpt_never_contains_the_full_secret():
    secret = "sk-or-v1-" + "0" * 40
    excerpt = redact_excerpt(secret)
    assert secret not in excerpt
    assert len(excerpt) < len(secret) + 40
    assert "[redacted" in excerpt


def test_no_rendered_finding_output_contains_the_raw_secret():
    """Every surface a Finding reaches: fields, repr, and the marker JSON."""
    import json

    secret = "sk-or-v1-" + "0" * 40
    text = f'{{"authorization": "Bearer {secret}"}}'
    findings = scan_text(text, [secret])
    assert findings

    for finding in findings:
        rendered = " ".join([
            finding.excerpt,
            finding.pattern,
            repr(finding),
            str(finding),
            json.dumps(finding.as_marker()),
        ])
        assert secret not in rendered
        # not even a long prefix of it
        assert secret[:12] not in rendered


def test_marker_shape_is_the_contract():
    marker = Finding(123, "openrouter-key", "sk-o...[redacted]").as_marker()
    assert marker == {
        "reason": "secret-scan",
        "pattern": "openrouter-key",
        "line": 123,
        "excerpt": "sk-o...[redacted]",
    }
    assert list(marker) == ["reason", "pattern", "line", "excerpt"]


# --- OpenAI keys and encrypted reasoning (web-launch-056 review) -------------

import json as _json  # noqa: E402
import random as _random  # noqa: E402

import pytest  # noqa: E402

from blenderbench.transcript_safety import blank_encrypted_blobs  # noqa: E402

_B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
# Realistic shapes: every OpenAI key carries T3BlbkFJ (base64 "OpenAI").
OPENAI_KEYS = {
    "project": "sk-proj-Ab3_" + "x9Yz-" * 8 + "T3BlbkFJ" + "Qw_9-" * 8,
    "service-account": "sk-svcacct-Ab3_" + "x9Yz-" * 8 + "T3BlbkFJ" + "Qw_9" * 8,
    "admin": "sk-admin-Ab3_" + "x9Yz-" * 8 + "T3BlbkFJ" + "Qw_9" * 8,
    "user-none": "sk-None-Ab3" + "x9Yz" * 8 + "T3BlbkFJ" + "Qw9" * 8,
    "legacy": "sk-" + "Test1" * 4 + "T3BlbkFJ" + "Demo" * 5,
}
OPENAI_PATTERNS = {"openai-key", "openai-project-key", "openai-key-marker"}


@pytest.mark.parametrize("kind", sorted(OPENAI_KEYS))
@pytest.mark.parametrize("before", ["\n", "\t", "\r", "é", "", " ", "="])
def test_openai_keys_caught_after_json_escapes(kind, before):
    # scan_text reads raw JSONL: json.dumps writes "\n" as backslash-n, so
    # the key follows a letter (n, t, r, or the u00e9 escape's last digit).
    line = _json.dumps({"t": f"ENV:{before}{OPENAI_KEYS[kind]}"})
    found = {f.pattern for f in scan_text(line, [])}
    assert found & OPENAI_PATTERNS, (kind, line)
    assert "openai-key-marker" in found


def test_legacy_sk_key_without_marker_still_caught_after_escape():
    # What the old unanchored openai-key pattern caught (any provider's sk-).
    line = _json.dumps({"t": "OPENAI:\nsk-" + "0" * 32})
    assert "openai-key" in {f.pattern for f in scan_text(line, [])}


def _blob(size: int, seed: int, inject: str = "") -> str:
    rng = _random.Random(seed)
    body = "".join(rng.choice(_B64URL) for _ in range(size))
    mid = size // 2
    return "gAAAAA" + body[:mid] + inject + body[mid:]


@pytest.mark.parametrize("inject", [
    "ghp_" + "a1B2c3D4e5" * 4,      # github-token shape
    "sk-" + "Zz9" * 10,             # legacy sk- shape
    "xoxb-" + "q-1" * 6,            # slack shape
    "sk-proj-" + "Q_w-" * 8,        # project-key shape, no marker
])
def test_encrypted_reasoning_never_trips_shape_patterns(inject):
    blob = _blob(20_000, seed=7, inject=inject)
    item = {"type": "reasoning", "id": "rs_1", "summary": [], "encrypted_content": blob}
    plain = _json.dumps({"response": {"provider_content": [item]}})
    # The same item inside a recorded wire body: JSON in a JSON string.
    nested = _json.dumps({"request": {"body": _json.dumps({"input": [item]})}})
    assert '\\"encrypted_content\\": \\"gAAAA' in nested
    for line in (plain, nested, plain.replace(": ", ":")):
        assert scan_text(line, []) == [], line[:80]


def test_blanking_keeps_length_and_everything_else():
    blob = _blob(500, seed=1)
    line = _json.dumps({"encrypted_content": blob, "note": "ghp_" + "a" * 36})
    blanked = blank_encrypted_blobs(line)
    assert len(blanked) == len(line)
    assert blob not in blanked and "*" * len(blob) in blanked
    # A real secret next to the blob is still found.
    assert {f.pattern for f in scan_text(line, [])} == {"github-token"}


def test_key_cannot_hide_inside_an_encrypted_field():
    key = OPENAI_KEYS["project"]
    # Masquerading as a blob: the marker pattern scans the unblanked line.
    disguised = _json.dumps({"encrypted_content": "gAAAAA" + key})
    assert "openai-key-marker" in {f.pattern for f in scan_text(disguised, [])}
    # A value that is not a Fernet token is never blanked at all.
    plain = _json.dumps({"encrypted_content": "ghp_" + "a" * 36})
    assert blank_encrypted_blobs(plain) == plain
    assert "github-token" in {f.pattern for f in scan_text(plain, [])}


def test_large_blob_scan_is_clean_and_fast():
    import time
    blob = _blob(2_000_000, seed=42)
    line = _json.dumps({"encrypted_content": blob})
    started = time.monotonic()
    assert scan_text(line, []) == []
    assert time.monotonic() - started < 5


# --- web-launch-058: Gemini thought signatures in published transcripts -----

def test_strip_replaces_thought_signatures_in_both_spellings():
    import json

    from blenderbench.transcript_safety import STRIPPED_SIGNATURE, strip_encrypted_blobs
    line = ('{"provider_content": [{"thought_signature": "Q2lZQUFBQUFB+/=="}], '
            '"body": "{\\"thoughtSignature\\": \\"U0lHTkFUVVJFXzEyMzQ=\\"}"}')
    out = strip_encrypted_blobs(line)
    assert "Q2lZQUFBQUFB" not in out and "U0lHTkFUVVJF" not in out
    assert out.count(STRIPPED_SIGNATURE) == 2
    assert strip_encrypted_blobs(out) == out
    json.loads(out)
