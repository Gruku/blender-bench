// User intent: let someone at another PC glance at the runner window and see what each running job is doing -
// splat stage chips, view and training bars, an eval's turns and tool calls - plus a small picture that refreshes.
// This module turns the console's /api/queue job list into plain rows the window draws, and decodes thumbnails;
// it has no UI or network code, so it is testable and cannot block the window.
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChipState {
    Pending,
    Running,
    Done,
    Failed,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Chip {
    pub label: String,
    pub state: ChipState,
}

/// One running or queued job as the window shows it.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct JobRow {
    pub id: String,
    /// "SPLAT", "EVAL", or the job type upper-cased.
    pub kind: String,
    pub run_id: String,
    pub title: String,
    pub queued: bool,
    /// Short stage text: "views", "training", "turn 4 · running execute_blender_code".
    pub stage: String,
    pub chips: Vec<Chip>,
    /// The current stage's bar (views rendered, training step, capture frames), 0..=1.
    pub bar: Option<f32>,
    pub bar_text: String,
    /// Loss, splat count, ETA, elapsed.
    pub detail: String,
    /// Whole-job progress for a splat job, 0..=1.
    pub overall: Option<f32>,
    /// The job stopped reporting for a while (hung or busy), shown as a hint.
    pub stale: bool,
    /// Changes when the console has a newer picture; None when there is none.
    pub preview_stamp: Option<String>,
    pub preview_label: String,
}

pub fn fmt_int(n: u64) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    out
}

pub fn fmt_duration(secs: u64) -> String {
    match secs {
        0..=59 => format!("{secs} s"),
        60..=3599 => format!("{} min", (secs + 30) / 60),
        _ => format!("{} h {:02} min", secs / 3600, (secs % 3600) / 60),
    }
}

pub fn shorten(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_owned();
    }
    let keep = max.saturating_sub(1);
    let head = keep * 2 / 3;
    let tail = keep - head;
    let chars: Vec<char> = text.chars().collect();
    format!("{}…{}", chars[..head].iter().collect::<String>(), chars[chars.len() - tail..].iter().collect::<String>())
}

fn frac(done: Option<u64>, total: Option<u64>) -> Option<f32> {
    let (done, total) = (done?, total?);
    (total > 0).then(|| (done as f32 / total as f32).clamp(0.0, 1.0))
}

fn str_of<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or("")
}

fn chip_state(name: &str) -> ChipState {
    match name {
        "running" => ChipState::Running,
        "done" => ChipState::Done,
        "failed" => ChipState::Failed,
        _ => ChipState::Pending,
    }
}

fn preview_stamp(progress: &Value) -> Option<String> {
    let stamp = progress["preview"]["stamp"].as_str()?;
    (!stamp.is_empty()).then(|| stamp.to_owned())
}

fn splat_row(row: &mut JobRow, p: &Value) {
    let stages = p["stages"].as_array().cloned().unwrap_or_default();
    row.chips = stages
        .iter()
        .map(|s| Chip { label: str_of(s, "label").to_owned(), state: chip_state(str_of(s, "state")) })
        .collect();
    row.overall = p["pct"].as_f64().map(|v| (v as f32).clamp(0.0, 1.0));
    let running = stages.iter().find(|s| s["state"] == "running");
    let mut detail: Vec<String> = Vec::new();
    match running.map(|s| str_of(s, "name")) {
        Some("views") => {
            let (done, total) = (p["views"]["done"].as_u64(), p["views"]["total"].as_u64());
            row.stage = "rendering views".into();
            row.bar = frac(done, total);
            if let (Some(d), Some(t)) = (done, total) {
                row.bar_text = format!("views {d} / {t}");
            }
        }
        Some("trained") => {
            let t = &p["train"];
            let (step, total) = (t["step"].as_u64(), t["total"].as_u64());
            row.stage = "training".into();
            row.bar = frac(step, total);
            row.bar_text = match (step, total) {
                (Some(s), Some(tot)) => format!("step {} / {}{}", fmt_int(s), fmt_int(tot), if t["exact"] == true { "" } else { " (est.)" }),
                (None, Some(tot)) => format!("starting training, {} steps", fmt_int(tot)),
                _ => String::new(),
            };
            if let Some(loss) = t["loss"].as_f64() {
                detail.push(format!("loss {loss:.4}"));
            }
            if let Some(n) = t["splats"].as_u64() {
                detail.push(format!("{} splats", fmt_int(n)));
            }
        }
        Some("sky") => row.stage = "rendering sky".into(),
        Some("lod") => row.stage = "compressing (LOD)".into(),
        _ => {
            row.stage = match str_of(p, "state") {
                "failed" => "failed".into(),
                "done" => "finished".into(),
                _ => "starting".into(),
            }
        }
    }
    if let Some(eta) = p["eta_s"].as_u64() {
        detail.push(format!("~{} left in this stage", fmt_duration(eta)));
    }
    if let Some(el) = p["elapsed_s"].as_f64() {
        detail.push(format!("elapsed {}", fmt_duration(el as u64)));
    }
    if let Some(o) = row.overall {
        detail.push(format!("{:.0}% overall", o * 100.0));
    }
    row.detail = detail.join(" · ");
    row.stale = p["stale"] == true;
}

fn eval_row(row: &mut JobRow, p: &Value) {
    let turns = p["llm_calls"].as_u64().unwrap_or(0);
    let calls = p["tool_calls"].as_u64();
    let budget = p["tool_call_budget"].as_u64();
    row.stage = match str_of(p, "phase") {
        "capture" => "capturing renders".into(),
        "modeling" => "modeling".into(),
        _ => "starting".into(),
    };
    if str_of(p, "phase") == "capture" {
        row.bar = p["capture_percent"].as_f64().map(|v| (v as f32 / 100.0).clamp(0.0, 1.0));
        row.bar_text = match (p["capture_completed"].as_u64(), p["capture_total"].as_u64()) {
            (Some(d), Some(t)) => format!("capture {d} / {t}"),
            _ => String::new(),
        };
    } else {
        row.bar = frac(calls, budget);
        row.bar_text = match (calls, budget) {
            (Some(c), Some(b)) => format!("tool calls {c} / {b}"),
            _ => String::new(),
        };
    }
    let mut detail = vec![format!("turn {turns}")];
    if let Some(c) = calls {
        detail.push(format!("{c} tool calls"));
    }
    let activity = str_of(p, "activity");
    if !activity.is_empty() {
        detail.push(activity.to_owned());
    }
    if let Some(el) = p["elapsed_s"].as_f64() {
        detail.push(format!("elapsed {}", fmt_duration(el as u64)));
    }
    row.detail = detail.join(" · ");
    row.stale = p["idle_s"].as_f64().is_some_and(|s| s > 600.0);
}

/// A job's (type, run id, title) as the windows name it: an eval is "task · contestant", anything else its run id.
pub fn job_identity(job: &Value) -> (String, String, String) {
    let kind = str_of(job, "type").to_owned();
    let run_id = job["run_id"].as_str().or_else(|| job["subject"]["run_id"].as_str()).unwrap_or("").to_owned();
    let title = if kind == "eval" {
        let (task, who) = (str_of(job, "task"), str_of(job, "contestant"));
        format!("{task} · {who}")
    } else {
        run_id.clone()
    };
    (kind, run_id, title)
}

/// Rows for the console's /api/queue answer: running jobs first, then queued ones. Anything unexpected is
/// skipped or shown without detail; a malformed answer yields no rows.
pub fn parse_jobs(queue: &Value) -> Vec<JobRow> {
    let mut rows = Vec::new();
    for (key, queued) in [("running_jobs", false), ("pending", true)] {
        for job in queue[key].as_array().into_iter().flatten() {
            let id = str_of(job, "id");
            if id.is_empty() {
                continue;
            }
            let (kind, run_id, title) = job_identity(job);
            let kind = kind.as_str();
            let mut row = JobRow {
                id: id.to_owned(),
                kind: if kind.is_empty() { "JOB".into() } else { kind.to_uppercase() },
                run_id,
                title,
                queued,
                ..Default::default()
            };
            let progress = &job["progress"];
            if !queued && progress.is_object() {
                match kind {
                    "splat" => splat_row(&mut row, progress),
                    "eval" => eval_row(&mut row, progress),
                    _ => {}
                }
                row.preview_stamp = preview_stamp(progress);
                row.preview_label = progress["preview"]["label"].as_str().unwrap_or("").to_owned();
            }
            if queued {
                row.stage = "queued".into();
            } else if row.stage.is_empty() {
                row.stage = "running".into();
            }
            rows.push(row);
        }
    }
    rows
}

/// A decoded thumbnail, ready to become a texture. `gen` grows with every new picture.
#[derive(Clone, Debug)]
pub struct Thumb {
    pub gen: u64,
    pub stamp: String,
    pub width: usize,
    pub height: usize,
    pub rgba: Vec<u8>,
}

pub const MAX_THUMB_BYTES: usize = 2 * 1024 * 1024;
const MAX_THUMB_SIDE: u32 = 1024;
/// The full-screen picture (preview?full=1, longest side <= 2048).
pub const MAX_FULL_BYTES: usize = 8 * 1024 * 1024;
const MAX_FULL_SIDE: u32 = 2048;

/// Decode the console's preview JPEG. None for anything else (a console error body, a torn download, an
/// oversized image): the window keeps its previous picture.
pub fn decode_thumb(bytes: &[u8], stamp: &str, gen: u64) -> Option<Thumb> {
    decode_picture(bytes, stamp, gen, MAX_THUMB_BYTES, MAX_THUMB_SIDE)
}

/// The same for the full-screen picture, with its larger limits.
pub fn decode_full(bytes: &[u8], stamp: &str, gen: u64) -> Option<Thumb> {
    decode_picture(bytes, stamp, gen, MAX_FULL_BYTES, MAX_FULL_SIDE)
}

fn decode_picture(bytes: &[u8], stamp: &str, gen: u64, max_bytes: usize, max_side: u32) -> Option<Thumb> {
    if bytes.len() > max_bytes {
        return None;
    }
    let img = image::load_from_memory_with_format(bytes, image::ImageFormat::Jpeg).ok()?;
    if img.width() > max_side || img.height() > max_side {
        return None;
    }
    let rgba = img.to_rgba8();
    Some(Thumb { gen, stamp: stamp.to_owned(), width: rgba.width() as usize, height: rgba.height() as usize, rgba: rgba.into_raw() })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn splat_queue(stage: &str) -> Value {
        let stages = match stage {
            "views" => json!([
                {"name": "views", "label": "VIEWS", "state": "running", "done": 120, "total": 222},
                {"name": "sky", "label": "SKY", "state": "pending"},
                {"name": "trained", "label": "TRAIN", "state": "pending", "step": null, "total": 15000},
                {"name": "lod", "label": "LOD", "state": "pending"}]),
            _ => json!([
                {"name": "views", "label": "VIEWS", "state": "done"},
                {"name": "sky", "label": "SKY", "state": "done"},
                {"name": "trained", "label": "TRAIN", "state": "running", "step": 4200, "total": 15000},
                {"name": "lod", "label": "LOD", "state": "pending"}]),
        };
        json!({
            "running_jobs": [{
                "id": "j7", "type": "splat", "status": "running", "run_id": "tower__sonnet__r1__2026",
                "progress": {
                    "schema": 1, "kind": "splat", "state": "running", "stage": stage, "stages": stages,
                    "views": {"done": 120, "total": 222},
                    "train": {"step": 4200, "total": 15000, "loss": 0.0409, "splats": 415002, "exact": false},
                    "pct": 0.43, "eta_s": 300, "elapsed_s": 1260.5, "stale": false,
                    "preview": {"kind": "view", "label": "latest view", "stamp": "1700000000"}}
            }],
            "pending": [{"id": "j8", "type": "eval", "status": "pending", "task": "smoke-cube",
                         "contestant": "sonnet-5/raw", "progress": null}]
        })
    }

    #[test]
    fn splat_views_stage_shows_chips_bar_and_stamp() {
        let rows = parse_jobs(&splat_queue("views"));
        assert_eq!(rows.len(), 2);
        let r = &rows[0];
        assert_eq!((r.kind.as_str(), r.stage.as_str()), ("SPLAT", "rendering views"));
        assert_eq!(r.bar_text, "views 120 / 222");
        assert!((r.bar.unwrap() - 120.0 / 222.0).abs() < 1e-6);
        assert_eq!(r.chips.iter().map(|c| (c.label.as_str(), c.state)).collect::<Vec<_>>(), vec![
            ("VIEWS", ChipState::Running), ("SKY", ChipState::Pending), ("TRAIN", ChipState::Pending), ("LOD", ChipState::Pending)]);
        assert_eq!(r.preview_stamp.as_deref(), Some("1700000000"));
        assert!(r.detail.contains("~5 min left") && r.detail.contains("43% overall"), "{}", r.detail);
    }

    #[test]
    fn splat_training_stage_shows_step_loss_and_splat_count() {
        let rows = parse_jobs(&splat_queue("trained"));
        let r = &rows[0];
        assert_eq!(r.stage, "training");
        assert_eq!(r.bar_text, "step 4,200 / 15,000 (est.)");
        assert!(r.detail.contains("loss 0.0409") && r.detail.contains("415,002 splats"), "{}", r.detail);
        assert_eq!(r.chips[0].state, ChipState::Done);
        assert_eq!(r.chips[2].state, ChipState::Running);
    }

    #[test]
    fn queued_jobs_have_no_progress_and_eval_titles_name_task_and_model() {
        let rows = parse_jobs(&splat_queue("views"));
        let q = &rows[1];
        assert!(q.queued && q.stage == "queued" && q.bar.is_none() && q.preview_stamp.is_none());
        assert_eq!(q.title, "smoke-cube · sonnet-5/raw");
    }

    #[test]
    fn eval_modeling_and_capture_rows() {
        let queue = json!({"running_jobs": [{
            "id": "j1", "type": "eval", "task": "t", "contestant": "c", "run_id": "r",
            "progress": {"phase": "modeling", "llm_calls": 7, "tool_calls": 12, "tool_call_budget": 40,
                         "activity": "Running execute_blender_code", "elapsed_s": 95.0, "idle_s": 3.0,
                         "preview": {"kind": "screenshot", "stamp": "42"}}}]});
        let r = &parse_jobs(&queue)[0];
        assert_eq!((r.stage.as_str(), r.bar_text.as_str()), ("modeling", "tool calls 12 / 40"));
        assert!(r.detail.starts_with("turn 7 · 12 tool calls · Running execute_blender_code"), "{}", r.detail);
        assert_eq!(r.preview_stamp.as_deref(), Some("42"));
        let cap = json!({"running_jobs": [{"id": "j2", "type": "eval", "progress": {
            "phase": "capture", "capture_percent": 50.0, "capture_completed": 2, "capture_total": 4, "llm_calls": 3}}]});
        let c = &parse_jobs(&cap)[0];
        assert_eq!((c.stage.as_str(), c.bar_text.as_str(), c.bar), ("capturing renders", "capture 2 / 4", Some(0.5)));
    }

    #[test]
    fn other_job_types_and_malformed_answers_do_not_break_parsing() {
        assert!(parse_jobs(&json!(null)).is_empty());
        assert!(parse_jobs(&json!({"running_jobs": "nope", "pending": [1, null, {"type": "x"}]})).is_empty());
        let bake = json!({"running_jobs": [{"id": "j3", "type": "material-bake", "run_id": "r9", "progress": {"x": 1}}]});
        let r = &parse_jobs(&bake)[0];
        assert_eq!((r.kind.as_str(), r.stage.as_str(), r.title.as_str()), ("MATERIAL-BAKE", "running", "r9"));
        // A splat job that has not written progress.json yet (null) is simply "running".
        let fresh = json!({"running_jobs": [{"id": "j4", "type": "splat", "run_id": "r", "progress": null}]});
        assert_eq!(parse_jobs(&fresh)[0].stage, "running");
    }

    #[test]
    fn number_and_duration_formatting() {
        assert_eq!((fmt_int(0), fmt_int(999), fmt_int(15000), fmt_int(1234567)), ("0".into(), "999".into(), "15,000".into(), "1,234,567".into()));
        assert_eq!((fmt_duration(42), fmt_duration(300), fmt_duration(3720)), ("42 s".into(), "5 min".into(), "1 h 02 min".into()));
        assert_eq!(shorten("short", 10), "short");
        let s = shorten("abandoned-village__claude-fable-5.2-think-high__r1__20261112-121218", 30);
        assert_eq!(s.chars().count(), 30);
        assert!(s.contains('…'));
    }

    fn tiny_jpeg() -> Vec<u8> {
        let img = image::RgbImage::from_pixel(8, 4, image::Rgb([200, 40, 40]));
        let mut out = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgb8(img).write_to(&mut out, image::ImageFormat::Jpeg).unwrap();
        out.into_inner()
    }

    #[test]
    fn decodes_a_jpeg_and_refuses_everything_else() {
        let t = decode_thumb(&tiny_jpeg(), "s1", 3).expect("jpeg");
        assert_eq!((t.width, t.height, t.gen, t.stamp.as_str()), (8, 4, 3, "s1"));
        assert_eq!(t.rgba.len(), 8 * 4 * 4);
        assert!(decode_thumb(b"{\"error\": \"no preview\"}", "s", 1).is_none());
        assert!(decode_thumb(&tiny_jpeg()[..20], "s", 1).is_none());
        assert!(decode_thumb(&vec![0u8; MAX_THUMB_BYTES + 1], "s", 1).is_none());
    }
}
