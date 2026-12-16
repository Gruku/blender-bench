// User intent: one set of controls and status marks for both windows (button kinds and sizes, action rows, confirm
// panels, notices, status marks, section cards, block tabs, job rows), so similar actions look and behave the same.
use super::theme::*;
use crate::progress::{self, ChipState, JobRow};
use eframe::egui::{self, Color32, CornerRadius, FontId, Pos2, Rect, Response, RichText, Sense, Shape, Stroke, StrokeKind, Ui, Vec2, WidgetInfo, WidgetType};

/// Where a row's value column starts: StatusMark 12 + gap 8 + label column 92.
pub const VALUE_COL: f32 = 112.0;
/// Height of the two button sizes; nothing else is used.
pub const HEIGHT_MD: f32 = 32.0;
pub const HEIGHT_SM: f32 = 26.0;
pub const GAP: f32 = 8.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// At most one per section: the action its current problem needs.
    Primary,
    Secondary,
    /// Interrupts work or leaves the PC; its label names the consequence.
    Danger,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Size {
    /// 32 pt: every action.
    Md,
    /// 26 pt: per-row helpers ("Open", "Open folder").
    Sm,
}

impl Size {
    pub fn height(self) -> f32 {
        match self {
            Size::Md => HEIGHT_MD,
            Size::Sm => HEIGHT_SM,
        }
    }
    fn font(self) -> f32 {
        match self {
            Size::Md => SIZE_BUTTON_MD,
            Size::Sm => SIZE_BUTTON_SM,
        }
    }
    fn pad_x(self) -> f32 {
        match self {
            Size::Md => 14.0,
            Size::Sm => 10.0,
        }
    }
    fn min_width(self) -> f32 {
        match self {
            Size::Md => 96.0,
            Size::Sm => 64.0,
        }
    }
}

/// How a button is drawn and whether it reacts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BtnState {
    Ready,
    /// Not clickable now; the reason is printed under the row, never only in a tooltip.
    Disabled(String),
    /// The button that started a job: stays in place, label turned into the running verb ("Rebuilding 1:23").
    Busy(String),
}

struct Look {
    fill: Color32,
    border: Color32,
    text: Color32,
}

fn blend_over(base: Color32, over: Color32) -> Color32 {
    let a = over.a() as f32 / 255.0;
    let mix = |b: u8, o: u8| (b as f32 * (1.0 - a) + o as f32 * a).round() as u8;
    Color32::from_rgb(mix(base.r(), over.r()), mix(base.g(), over.g()), mix(base.b(), over.b()))
}

/// A tone's tinted fill over the raised surface: what a notice or panel is painted with.
pub fn tone_fill(tone: Tone) -> Color32 {
    blend_over(GROUND_10, tone.subtle())
}

fn look(kind: Kind, hovered: bool, pressed: bool) -> Look {
    match (kind, pressed, hovered) {
        (Kind::Primary, true, _) => Look { fill: SIGNATURE_MUTED, border: SIGNATURE, text: FG_BOLD },
        (Kind::Primary, _, true) => Look { fill: SIGNATURE_VIVID, border: SIGNATURE_VIVID, text: ON_SIGNATURE },
        (Kind::Primary, ..) => Look { fill: SIGNATURE, border: SIGNATURE_VIVID, text: ON_SIGNATURE },
        (Kind::Secondary, true, _) => Look { fill: SIGNATURE_MUTED, border: SIGNATURE, text: FG_BOLD },
        (Kind::Secondary, _, true) => Look { fill: GROUND_20, border: GROUND_30, text: FG_BOLD },
        (Kind::Secondary, ..) => Look { fill: GROUND_15, border: GROUND_30, text: FG },
        (Kind::Danger, true, _) => Look { fill: blend_over(GROUND_10, Color32::from_rgba_unmultiplied(0xd1, 0x43, 0x43, 110)), border: CRITICAL, text: FG_BOLD },
        (Kind::Danger, _, true) => Look { fill: blend_over(GROUND_10, Color32::from_rgba_unmultiplied(0xd1, 0x43, 0x43, 70)), border: CRITICAL, text: FG_BOLD },
        (Kind::Danger, ..) => Look { fill: tone_fill(Tone::Critical), border: CRITICAL, text: FG_BOLD },
    }
}

/// The one painted button. Width follows the label (never below the size's minimum); height is the size's.
fn paint_button(ui: &mut Ui, label: &str, size: Size, look_for: impl Fn(bool, bool) -> Look, corner: CornerRadius, enabled: bool, dim: bool) -> Response {
    let font = FontId::new(size.font(), family_bold());
    let galley = ui.painter().layout_no_wrap(label.to_owned(), font, FG);
    let width = (galley.size().x + 2.0 * size.pad_x()).max(size.min_width());
    let (rect, resp) = ui.allocate_exact_size(Vec2::new(width, size.height()), if enabled { Sense::click() } else { Sense::hover() });
    resp.widget_info(|| WidgetInfo::labeled(WidgetType::Button, enabled, label));
    let l = look_for(enabled && resp.hovered(), enabled && resp.is_pointer_button_down_on());
    let fade = |c: Color32| if dim { c.gamma_multiply(0.4) } else { c };
    ui.painter().rect(rect, corner, fade(l.fill), Stroke::new(1.0, fade(l.border)), StrokeKind::Inside);
    let text_pos = Pos2::new(rect.center().x - galley.size().x / 2.0, rect.center().y - galley.size().y / 2.0);
    ui.painter().galley_with_override_text_color(text_pos, galley, fade(l.text));
    if enabled {
        resp.on_hover_cursor(egui::CursorIcon::PointingHand)
    } else {
        resp
    }
}

/// An enabled button of the given kind and size.
pub fn button(ui: &mut Ui, label: &str, kind: Kind, size: Size) -> Response {
    button_state(ui, label, kind, size, &BtnState::Ready)
}

pub fn button_state(ui: &mut Ui, label: &str, kind: Kind, size: Size, state: &BtnState) -> Response {
    let radius = CornerRadius::same(4);
    match state {
        BtnState::Ready => paint_button(ui, label, size, |h, p| look(kind, h, p), radius, true, false),
        BtnState::Disabled(_) => paint_button(ui, label, size, |_, _| look(kind, false, false), radius, false, true),
        BtnState::Busy(verb) => paint_button(
            ui,
            verb,
            size,
            |_, _| Look { fill: blend_over(GROUND_10, signature_glow_strong()), border: SIGNATURE, text: FG_BOLD },
            radius,
            false,
            false,
        ),
    }
}

pub struct ActionBtn {
    pub label: String,
    pub kind: Kind,
    pub state: BtnState,
    /// A disabled button with no reason line of its own because blocker lines printed beside it say why.
    pub explained_elsewhere: bool,
}

impl ActionBtn {
    pub fn new(label: impl Into<String>, kind: Kind) -> Self {
        Self { label: label.into(), kind, state: BtnState::Ready, explained_elsewhere: false }
    }
    pub fn state(mut self, state: BtnState) -> Self {
        self.state = state;
        self
    }
    pub fn disabled(self, reason: impl Into<String>) -> Self {
        self.state(BtnState::Disabled(reason.into()))
    }
    pub fn explained_elsewhere(mut self) -> Self {
        self.explained_elsewhere = true;
        self
    }
    pub fn busy(self, verb: impl Into<String>) -> Self {
        self.state(BtnState::Busy(verb.into()))
    }
    pub fn enabled_if(self, ok: bool, reason: &str) -> Self {
        if ok {
            self
        } else {
            self.disabled(reason)
        }
    }
}

/// Runs the closure indented to the value column (under a status row's text).
pub fn in_value_col<R>(ui: &mut Ui, add: impl FnOnce(&mut Ui) -> R) -> R {
    ui.horizontal_top(|ui| {
        ui.add_space(VALUE_COL);
        ui.vertical(add).inner
    })
    .inner
}

thread_local! {
    /// Labels of disabled buttons that were drawn without a reason: a rule breach the tests look for.
    static UNEXPLAINED: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// Drains the labels of disabled buttons drawn on this thread without a printed reason.
pub fn take_unexplained_disabled() -> Vec<String> {
    UNEXPLAINED.with(|u| std::mem::take(&mut *u.borrow_mut()))
}

/// The one action pattern: buttons left to right in the order given, 8 pt apart, Md size, then one printed line per
/// distinct reason a button is disabled. Returns the index of the clicked button.
pub fn action_row(ui: &mut Ui, buttons: &[ActionBtn]) -> Option<usize> {
    let mut clicked = None;
    ui.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing = Vec2::new(GAP, GAP);
        for (i, b) in buttons.iter().enumerate() {
            if button_state(ui, &b.label, b.kind, Size::Md, &b.state).clicked() && matches!(b.state, BtnState::Ready) {
                clicked = Some(i);
            }
        }
    });
    let mut seen: Vec<&str> = Vec::new();
    for b in buttons {
        if let BtnState::Disabled(reason) = &b.state {
            if reason.is_empty() {
                // A blocker line elsewhere in the same panel may already say why (see confirm_panel).
                if !b.explained_elsewhere {
                    UNEXPLAINED.with(|u| u.borrow_mut().push(b.label.clone()));
                }
            } else if !seen.contains(&reason.as_str()) {
                seen.push(reason);
            }
        }
    }
    for reason in seen {
        ui.add(egui::Label::new(meta(reason)).wrap());
    }
    clicked
}

/// A status as a painted 12 pt shape: ok = filled circle, warning = triangle, critical = diamond, busy = half-filled
/// circle, idle = hollow circle.
pub fn status_mark(ui: &mut Ui, tone: Tone) -> Response {
    let (rect, resp) = ui.allocate_exact_size(Vec2::new(12.0, 20.0), Sense::hover());
    let c = rect.center();
    let r = 6.0;
    let color = tone.color();
    let p = ui.painter();
    match tone {
        Tone::Ok => {
            p.circle_filled(c, r, color);
        }
        Tone::Warning => {
            let pts = vec![Pos2::new(c.x, c.y - r), Pos2::new(c.x + r, c.y + r - 1.0), Pos2::new(c.x - r, c.y + r - 1.0)];
            p.add(Shape::convex_polygon(pts, color, Stroke::NONE));
        }
        Tone::Critical => {
            let pts = vec![Pos2::new(c.x, c.y - r), Pos2::new(c.x + r, c.y), Pos2::new(c.x, c.y + r), Pos2::new(c.x - r, c.y)];
            p.add(Shape::convex_polygon(pts, color, Stroke::NONE));
        }
        Tone::Busy => {
            p.circle_stroke(c, r - 0.75, Stroke::new(1.5, color));
            // The right half, filled: a fan from the top to the bottom through the right edge.
            let inner = r - 1.5;
            let mut pts = Vec::new();
            for i in 0..=8 {
                let a = std::f32::consts::PI * i as f32 / 8.0;
                pts.push(Pos2::new(c.x + inner * a.sin(), c.y - inner * a.cos()));
            }
            p.add(Shape::convex_polygon(pts, color, Stroke::NONE));
        }
        Tone::Idle => {
            p.circle_stroke(c, r - 0.75, Stroke::new(1.5, color));
        }
    }
    resp
}

/// One status line: mark, row title in a fixed column, then the status words (wrapping) in the value column.
pub fn status_row(ui: &mut Ui, tone: Tone, label: &str, text: &str) {
    ui.horizontal_top(|ui| {
        status_mark(ui, tone);
        // 12 (mark) + 8 + 84 (title) + 8 = VALUE_COL: the value starts where in_value_col content does.
        ui.allocate_ui_with_layout(Vec2::new(VALUE_COL - 28.0, 20.0), egui::Layout::left_to_right(egui::Align::Center), |ui| {
            ui.set_min_size(Vec2::new(VALUE_COL - 28.0, 20.0));
            ui.add(egui::Label::new(row_title(label)).truncate());
        });
        ui.vertical(|ui| {
            ui.add_space(2.0);
            ui.add(egui::Label::new(body_bold(text)).wrap());
        });
    });
}

/// A boxed message: tone-tinted fill, full 1 pt border in the tone colour, mark, bold first line, optional action.
/// Returns true when its action was clicked. Never a side stripe.
pub fn notice(ui: &mut Ui, tone: Tone, title: &str, lines: &[String], action: Option<(&str, Kind)>) -> bool {
    let mut clicked = false;
    egui::Frame::new().fill(tone_fill(tone)).stroke(Stroke::new(1.0, tone.color())).corner_radius(CornerRadius::same(4)).inner_margin(12.0).show(ui, |ui| {
        ui.set_width(ui.available_width());
        ui.horizontal_top(|ui| {
            status_mark(ui, tone);
            ui.vertical(|ui| {
                ui.add(egui::Label::new(bold_line(title)).wrap());
                for l in lines {
                    ui.add(egui::Label::new(body(l)).wrap());
                }
                if let Some((label, kind)) = action {
                    ui.add_space(4.0);
                    clicked = button(ui, label, kind, Size::Md).clicked();
                }
            });
        });
    });
    clicked
}

fn bold_line(text: &str) -> RichText {
    RichText::new(text).font(FontId::new(SIZE_BODY, family_bold())).color(FG_BOLD)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfirmTone {
    /// Tinted info: nothing is interrupted.
    Info,
    /// Interrupts work or is blocked.
    Critical,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfirmResult {
    None,
    Confirm,
    CheckAgain,
    Cancel,
}

/// What an inline confirm step says and offers; see confirm_panel.
pub struct Confirm<'a> {
    pub tone: ConfirmTone,
    /// First line, bold: what happens.
    pub title: &'a str,
    /// Plain lines: what is built, shipped or stopped.
    pub lines: &'a [String],
    /// Why it cannot go ahead (critical lines with the diamond shape).
    pub blockers: &'a [String],
    /// An acknowledgement box that must be ticked first.
    pub ack: Option<(&'a mut bool, &'a str)>,
    pub confirm_label: &'a str,
    pub confirm_kind: Kind,
    /// Printed while the confirm button is disabled by an unticked box (blockers explain themselves).
    pub confirm_disabled: Option<&'a str>,
    /// Offer "Check again" (when the plan reads git).
    pub check_again: bool,
}

/// The one confirm step: opens inline under the action row (never a modal). Buttons: confirm, Check again, Cancel.
pub fn confirm_panel(ui: &mut Ui, c: Confirm<'_>) -> ConfirmResult {
    let (fill, border) = match c.tone {
        ConfirmTone::Info => (blend_over(GROUND_10, signature_glow()), SIGNATURE),
        ConfirmTone::Critical => (tone_fill(Tone::Critical), CRITICAL),
    };
    let mut result = ConfirmResult::None;
    let mut c = c;
    egui::Frame::new().fill(fill).stroke(Stroke::new(1.0, border)).corner_radius(CornerRadius::same(4)).inner_margin(12.0).show(ui, |ui| {
        ui.set_width(ui.available_width());
        ui.add(egui::Label::new(bold_line(c.title)).wrap());
        for l in c.lines {
            ui.add(egui::Label::new(body(l)).wrap());
        }
        for b in c.blockers {
            ui.horizontal_top(|ui| {
                status_mark(ui, Tone::Critical);
                ui.add(egui::Label::new(body_bold(b)).wrap());
            });
        }
        let ack_ok = match c.ack.as_mut() {
            Some((value, label)) => {
                ui.checkbox(value, body(*label));
                **value
            }
            None => true,
        };
        let can_go = c.blockers.is_empty() && ack_ok;
        ui.add_space(4.0);
        let mut confirm = ActionBtn::new(c.confirm_label, c.confirm_kind);
        if !can_go {
            let why = if c.blockers.is_empty() { c.confirm_disabled.unwrap_or("Tick the box above first") } else { "" };
            confirm = confirm.disabled(why);
            if !c.blockers.is_empty() {
                confirm = confirm.explained_elsewhere();
            }
        }
        let mut buttons = vec![confirm];
        if c.check_again {
            buttons.push(ActionBtn::new("Check again", Kind::Secondary));
        }
        buttons.push(ActionBtn::new("Cancel", Kind::Secondary));
        let n = buttons.len();
        result = match action_row(ui, &buttons) {
            Some(0) => ConfirmResult::Confirm,
            Some(i) if i == n - 1 => ConfirmResult::Cancel,
            Some(_) => ConfirmResult::CheckAgain,
            None => ConfirmResult::None,
        };
    });
    result
}

/// A titled card: the section label (with a quiet aside on the same line) over one raised surface.
pub fn section<R>(ui: &mut Ui, label: &str, aside: Option<&str>, body_fn: impl FnOnce(&mut Ui) -> R) -> R {
    ui.horizontal(|ui| {
        ui.label(section_label(label));
        if let Some(a) = aside {
            ui.label(meta(a));
        }
    });
    ui.add_space(6.0);
    card(ui, body_fn)
}

pub fn card<R>(ui: &mut Ui, add: impl FnOnce(&mut Ui) -> R) -> R {
    egui::Frame::new()
        .fill(GROUND_10)
        .stroke(Stroke::new(1.0, GROUND_20))
        .corner_radius(CornerRadius::same(6))
        .inner_margin(16.0)
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            // Rows inside a card breathe by 4 between lines; callers add 8 more between rows.
            ui.spacing_mut().item_spacing.y = 4.0;
            add(ui)
        })
        .inner
}

/// Tabs as blocks attached to the panel they open: no gap, the selected one tinted with a full border.
pub fn block_tabs<T: Copy + PartialEq>(ui: &mut Ui, current: &mut T, tabs: &[(T, &str)]) {
    ui.horizontal(|ui| {
        ui.spacing_mut().item_spacing = Vec2::new(2.0, 0.0);
        for (value, label) in tabs {
            let selected = *current == *value;
            let corner = CornerRadius { nw: 4, ne: 4, sw: 0, se: 0 };
            let resp = paint_button(
                ui,
                label,
                Size::Md,
                |hovered, _| {
                    if selected {
                        Look { fill: blend_over(GROUND_0, signature_glow_strong()), border: SIGNATURE, text: FG_BOLD }
                    } else if hovered {
                        Look { fill: GROUND_20, border: GROUND_30, text: FG_BOLD }
                    } else {
                        Look { fill: GROUND_15, border: GROUND_20, text: FG_SUBTLE }
                    }
                },
                corner,
                true,
                false,
            );
            if resp.clicked() {
                *current = *value;
            }
        }
    });
}

/// The panel under block_tabs: recessed surface, square top-left corner so the first tab joins it.
pub fn tab_panel<R>(ui: &mut Ui, add: impl FnOnce(&mut Ui) -> R) -> R {
    egui::Frame::new()
        .fill(GROUND_0)
        .stroke(Stroke::new(1.0, GROUND_30))
        .corner_radius(CornerRadius { nw: 0, ne: 4, sw: 4, se: 4 })
        .inner_margin(8.0)
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            add(ui)
        })
        .inner
}

/// A checkbox setting with its state in words beside it ("On: phones on this Wi-Fi can open the site").
pub fn toggle(ui: &mut Ui, value: &mut bool, label: &str, on_text: &str, off_text: &str) -> Response {
    let resp = ui.checkbox(value, body_bold(label));
    ui.add(egui::Label::new(meta(if *value { on_text } else { off_text })).wrap());
    resp
}

fn chip_look(state: ChipState) -> (Color32, Color32, Color32) {
    // (fill, border, text): tinted full-perimeter borders, no side rails.
    match state {
        ChipState::Running => (blend_over(GROUND_10, signature_glow_strong()), SIGNATURE, FG_BOLD),
        ChipState::Done => (tone_fill(Tone::Ok), SUCCESS, FG),
        ChipState::Failed => (tone_fill(Tone::Critical), CRITICAL, FG_BOLD),
        ChipState::Pending => (GROUND_15, GROUND_20, FG_SUBTLE),
    }
}

pub fn chip_ui(ui: &mut Ui, label: &str, state: ChipState) {
    let (fill, border, text) = chip_look(state);
    egui::Frame::new()
        .fill(fill)
        .stroke(Stroke::new(1.0, border))
        .corner_radius(CornerRadius::same(3))
        .inner_margin(egui::Margin::symmetric(6, 2))
        .show(ui, |ui| {
            ui.label(RichText::new(label).font(FontId::new(MIN_TEXT, family_bold())).color(text));
        });
}

pub fn bar_ui(ui: &mut Ui, fraction: Option<f32>, text: &str) {
    let width = ui.available_width();
    match fraction {
        Some(f) => {
            ui.add(egui::ProgressBar::new(f).desired_width(width).desired_height(12.0).fill(SIGNATURE).animate(false));
        }
        None => {
            // Unknown progress: an empty track, never a spinner (no motion).
            let (rect, _) = ui.allocate_exact_size(Vec2::new(width, 12.0), Sense::hover());
            ui.painter().rect_filled(rect, CornerRadius::same(3), GROUND_0);
        }
    }
    if !text.is_empty() {
        ui.label(readout(text));
    }
}

const THUMB_BOX: Vec2 = Vec2::new(132.0, 96.0);

/// One job: optional picture box on the left (the runner window), kind and run, stage chips, the stage bar and the
/// numbers. Compact rows (inside a station card) have no picture and sit one surface step above their card.
/// Returns true when the picture (or its Full screen button) was clicked.
pub fn job_row_ui(ui: &mut Ui, row: &JobRow, texture: Option<&egui::TextureHandle>, compact: bool) -> bool {
    let mut open = false;
    egui::Frame::new()
        .fill(if compact { GROUND_15 } else { GROUND_10 })
        .stroke(Stroke::new(1.0, GROUND_20))
        .corner_radius(CornerRadius::same(6))
        .inner_margin(10.0)
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.horizontal_top(|ui| {
                if !compact {
                    ui.vertical(|ui| {
                        ui.set_width(THUMB_BOX.x);
                        let sense = if texture.is_some() { Sense::click() } else { Sense::hover() };
                        let (rect, mut pic) = ui.allocate_exact_size(THUMB_BOX, sense);
                        ui.painter().rect_filled(rect, CornerRadius::same(4), GROUND_0);
                        match texture {
                            Some(tex) => {
                                let size = tex.size_vec2();
                                let scale = (THUMB_BOX.x / size.x).min(THUMB_BOX.y / size.y);
                                let drawn = Rect::from_center_size(rect.center(), size * scale);
                                egui::Image::new((tex.id(), drawn.size())).paint_at(ui, drawn);
                                if !row.preview_label.is_empty() {
                                    pic = pic.on_hover_text(&row.preview_label);
                                }
                                open |= pic.on_hover_cursor(egui::CursorIcon::PointingHand).clicked();
                                ui.add_space(4.0);
                                open |= button(ui, "Full screen", Kind::Secondary, Size::Sm).clicked();
                            }
                            None => {
                                ui.put(rect, egui::Label::new(meta("no picture yet").color(GROUND_30)));
                            }
                        }
                    });
                    ui.add_space(4.0);
                }
                ui.vertical(|ui| {
                    ui.horizontal_wrapped(|ui| {
                        ui.label(RichText::new(&row.kind).font(FontId::new(MIN_TEXT, family_mono_label())).color(SIGNATURE_VIVID));
                        ui.label(bold_line(&progress::shorten(&row.title, 36))).on_hover_text(&row.run_id);
                    });
                    ui.label(body(&row.stage));
                    if !row.chips.is_empty() {
                        ui.add_space(2.0);
                        ui.horizontal_wrapped(|ui| {
                            ui.spacing_mut().item_spacing.x = 4.0;
                            for chip in &row.chips {
                                chip_ui(ui, &chip.label, chip.state);
                            }
                        });
                    }
                    ui.add_space(4.0);
                    bar_ui(ui, row.bar, &row.bar_text);
                    if !row.detail.is_empty() {
                        ui.label(meta(&row.detail));
                    }
                    if row.stale {
                        ui.horizontal(|ui| {
                            status_mark(ui, Tone::Warning);
                            ui.label(body("no update for a while"));
                        });
                    }
                });
            });
        });
    open
}
