// User intent: one Reality Reprojection look (tokens, fonts, type scale, spacing) shared by the runner and station
// windows, so both read easily and never drift apart; nothing here hovers, lifts or casts a shadow.
use eframe::egui::{self, epaint::text::VariationCoords, Color32, CornerRadius, FontData, FontDefinitions, FontFamily, FontId, FontTweak, RichText, Stroke, TextStyle};
use std::collections::BTreeMap;

// Reality Reprojection, dark polarity.
pub const GROUND_0: Color32 = Color32::from_rgb(0x0d, 0x0d, 0x0c);
pub const GROUND_5: Color32 = Color32::from_rgb(0x15, 0x15, 0x14);
pub const GROUND_10: Color32 = Color32::from_rgb(0x1d, 0x1d, 0x1b);
pub const GROUND_15: Color32 = Color32::from_rgb(0x27, 0x27, 0x25);
pub const GROUND_20: Color32 = Color32::from_rgb(0x34, 0x33, 0x31);
pub const GROUND_30: Color32 = Color32::from_rgb(0x4d, 0x4c, 0x48);
pub const FG_DISABLED: Color32 = Color32::from_rgb(0x66, 0x64, 0x5f);
pub const FG_SUBTLE: Color32 = Color32::from_rgb(0xa0, 0x9c, 0x95);
pub const FG: Color32 = Color32::from_rgb(0xd2, 0xcf, 0xc8);
pub const FG_BOLD: Color32 = Color32::from_rgb(0xf5, 0xf3, 0xed);
pub const SIGNATURE: Color32 = Color32::from_rgb(0x5e, 0x79, 0xe6);
pub const SIGNATURE_VIVID: Color32 = Color32::from_rgb(0x8a, 0x9e, 0xeb);
pub const SIGNATURE_MUTED: Color32 = Color32::from_rgb(0x3f, 0x58, 0xc0);
/// Text on a signature fill: the near-black ground (4.9:1), because the light foregrounds only reach 3.6:1 on it.
pub const ON_SIGNATURE: Color32 = GROUND_0;
pub const SUCCESS: Color32 = Color32::from_rgb(0x3a, 0x9a, 0x5b);
pub const WARNING: Color32 = Color32::from_rgb(0xc4, 0x88, 0x1d);
pub const CRITICAL: Color32 = Color32::from_rgb(0xd1, 0x43, 0x43);

/// signature at 10 % and 20 %: the selected fill and the info panel fill.
pub fn signature_glow() -> Color32 {
    Color32::from_rgba_unmultiplied(0x5e, 0x79, 0xe6, 26)
}
pub fn signature_glow_strong() -> Color32 {
    Color32::from_rgba_unmultiplied(0x5e, 0x79, 0xe6, 51)
}

/// What a status is, as a shape plus a word plus a colour (never colour alone).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tone {
    Ok,
    Warning,
    Critical,
    /// Something is running or checking.
    Busy,
    /// Stopped, off or not known yet.
    Idle,
}

impl Tone {
    pub fn color(self) -> Color32 {
        match self {
            Tone::Ok => SUCCESS,
            Tone::Warning => WARNING,
            Tone::Critical => CRITICAL,
            Tone::Busy => SIGNATURE,
            Tone::Idle => FG_SUBTLE,
        }
    }

    /// The tone at 12 %: a notice's fill.
    pub fn subtle(self) -> Color32 {
        let c = self.color();
        Color32::from_rgba_unmultiplied(c.r(), c.g(), c.b(), 31)
    }
}

// Type scale (points). Nothing is below MIN_TEXT.
pub const MIN_TEXT: f32 = 12.0;
pub const SIZE_SECTION: f32 = 12.0;
pub const SIZE_BODY: f32 = 14.0;
pub const SIZE_META: f32 = 13.0;
pub const SIZE_ROW_TITLE: f32 = 16.0;
pub const SIZE_METRIC: f32 = 18.0;
pub const SIZE_BUTTON_MD: f32 = 14.0;
pub const SIZE_BUTTON_SM: f32 = 13.0;

/// DM Sans 700 (row titles, buttons).
pub fn family_bold() -> FontFamily {
    FontFamily::Name("dm-bold".into())
}
/// JetBrains Mono 800 (section labels).
pub fn family_mono_label() -> FontFamily {
    FontFamily::Name("mono-label".into())
}
/// JetBrains Mono 500 (log panes).
pub fn family_mono_log() -> FontFamily {
    FontFamily::Name("mono-log".into())
}

const DM_SANS: &[u8] = include_bytes!("../../assets/fonts/DMSans-Variable.ttf");
const JB_MONO: &[u8] = include_bytes!("../../assets/fonts/JetBrainsMono-Variable.ttf");

fn weighted(bytes: &'static [u8], wght: f32) -> FontData {
    FontData::from_static(bytes).tweak(FontTweak { coords: VariationCoords::new([(b"wght", wght)]), ..Default::default() })
}

/// DM Sans (body 600, bold 700) and JetBrains Mono (600 / 500 / 800), with egui's own fonts behind them for any
/// glyph they lack.
pub fn font_definitions() -> FontDefinitions {
    let mut fonts = FontDefinitions::default();
    let fallback_prop = fonts.families.get(&FontFamily::Proportional).cloned().unwrap_or_default();
    let fallback_mono = fonts.families.get(&FontFamily::Monospace).cloned().unwrap_or_default();
    let faces: [(&str, FontData); 5] = [
        ("dm-600", weighted(DM_SANS, 600.0)),
        ("dm-700", weighted(DM_SANS, 700.0)),
        ("jb-600", weighted(JB_MONO, 600.0)),
        ("jb-500", weighted(JB_MONO, 500.0)),
        ("jb-800", weighted(JB_MONO, 800.0)),
    ];
    for (name, data) in faces {
        fonts.font_data.insert(name.to_owned(), std::sync::Arc::new(data));
    }
    let chain = |first: &str, fallback: &[String]| {
        let mut v = vec![first.to_owned()];
        v.extend(fallback.iter().cloned());
        v
    };
    fonts.families.insert(FontFamily::Proportional, chain("dm-600", &fallback_prop));
    fonts.families.insert(family_bold(), chain("dm-700", &fallback_prop));
    fonts.families.insert(FontFamily::Monospace, chain("jb-600", &fallback_mono));
    fonts.families.insert(family_mono_log(), chain("jb-500", &fallback_mono));
    fonts.families.insert(family_mono_label(), chain("jb-800", &fallback_mono));
    fonts
}

pub fn text_styles() -> BTreeMap<TextStyle, FontId> {
    BTreeMap::from([
        (TextStyle::Small, FontId::new(SIZE_META, FontFamily::Proportional)),
        (TextStyle::Body, FontId::new(SIZE_BODY, FontFamily::Proportional)),
        (TextStyle::Button, FontId::new(SIZE_BUTTON_MD, family_bold())),
        (TextStyle::Heading, FontId::new(SIZE_ROW_TITLE, family_bold())),
        (TextStyle::Monospace, FontId::new(SIZE_META, FontFamily::Monospace)),
    ])
}

/// Fonts, colours, spacing and text styles for a window; call once when its context is created.
pub fn apply_theme(ctx: &egui::Context) {
    ctx.set_fonts(font_definitions());
    ctx.set_visuals(visuals());
    ctx.global_style_mut(|style| {
        style.text_styles = text_styles();
        style.spacing.item_spacing = egui::vec2(8.0, 6.0);
        style.spacing.button_padding = egui::vec2(14.0, 8.0);
        style.spacing.interact_size.y = 32.0;
        style.spacing.icon_width = 18.0;
        style.spacing.icon_width_inner = 10.0;
        style.spacing.icon_spacing = 8.0;
        style.spacing.window_margin = egui::Margin::same(16);
    });
}

pub fn visuals() -> egui::Visuals {
    let mut v = egui::Visuals::dark();
    v.panel_fill = GROUND_5;
    v.window_fill = GROUND_10;
    v.faint_bg_color = GROUND_10;
    v.extreme_bg_color = GROUND_0;
    v.code_bg_color = GROUND_0;
    v.window_stroke = Stroke::new(1.0, GROUND_20);
    // Surface stepping carries elevation; no shadows.
    v.window_shadow = egui::epaint::Shadow::NONE;
    v.popup_shadow = egui::epaint::Shadow::NONE;
    v.hyperlink_color = SIGNATURE_VIVID;
    // Indents are structure, not a rail.
    v.indent_has_left_vline = false;
    v.warn_fg_color = WARNING;
    v.error_fg_color = CRITICAL;
    v.selection.bg_fill = signature_glow_strong();
    v.selection.stroke = Stroke::new(1.0, SIGNATURE);
    let radius = CornerRadius::same(4);
    let w = &mut v.widgets;
    w.noninteractive.bg_stroke = Stroke::new(1.0, GROUND_20);
    w.noninteractive.fg_stroke = Stroke::new(1.0, FG);
    w.noninteractive.expansion = 0.0;
    for (state, fill, border) in [
        (&mut w.inactive, GROUND_15, GROUND_30),
        (&mut w.hovered, GROUND_20, GROUND_30),
        (&mut w.active, SIGNATURE_MUTED, SIGNATURE),
        (&mut w.open, GROUND_20, GROUND_30),
    ] {
        state.bg_fill = fill;
        state.weak_bg_fill = fill;
        state.bg_stroke = Stroke::new(1.0, border);
        state.corner_radius = radius;
        // Hover and press change colour only, never size.
        state.expansion = 0.0;
    }
    w.inactive.fg_stroke = Stroke::new(1.0, FG);
    w.hovered.fg_stroke = Stroke::new(1.0, FG_BOLD);
    w.active.fg_stroke = Stroke::new(1.0, FG_BOLD);
    v
}

// Text helpers: one place that knows the type scale, so no call site picks its own size or colour.

/// Mono 12 / 800, uppercase: a section's title.
pub fn section_label(text: &str) -> RichText {
    RichText::new(text.to_uppercase()).font(FontId::new(SIZE_SECTION, family_mono_label())).color(SIGNATURE_VIVID)
}
/// DM Sans 16 / 700: Site, Console, a runner's name.
pub fn row_title(text: impl Into<String>) -> RichText {
    RichText::new(text.into()).font(FontId::new(SIZE_ROW_TITLE, family_bold())).color(FG_BOLD)
}
/// DM Sans 14 / 600 in the default foreground.
pub fn body(text: impl Into<String>) -> RichText {
    RichText::new(text.into()).size(SIZE_BODY).color(FG)
}
/// Body text in the bold foreground: the value in a label/value pair.
pub fn body_bold(text: impl Into<String>) -> RichText {
    RichText::new(text.into()).size(SIZE_BODY).color(FG_BOLD)
}
/// DM Sans 13 / 600 in the subtle foreground: when it was checked, paths, reasons.
pub fn meta(text: impl Into<String>) -> RichText {
    RichText::new(text.into()).size(SIZE_META).color(FG_SUBTLE)
}
/// Mono 13 / 600: revisions, ports, versions, job numbers.
pub fn readout(text: impl Into<String>) -> RichText {
    RichText::new(text.into()).font(FontId::new(SIZE_META, FontFamily::Monospace)).color(FG)
}
/// Mono 18 / 600: running and queued counts.
pub fn metric(text: impl Into<String>) -> RichText {
    RichText::new(text.into()).font(FontId::new(SIZE_METRIC, FontFamily::Monospace)).color(FG_BOLD)
}
/// Mono 13 / 500: log panes.
pub fn log_line(text: impl Into<String>) -> RichText {
    RichText::new(text.into()).font(FontId::new(SIZE_META, family_mono_log())).color(FG)
}
