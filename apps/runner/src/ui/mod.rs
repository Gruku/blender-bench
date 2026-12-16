// User intent: the shared look and controls of the runner and station windows, in one place so both stay readable
// and consistent (tokens and fonts in theme, components in widgets).
pub mod theme;
pub mod widgets;

pub use theme::*;
pub use widgets::*;

#[cfg(test)]
mod tests {
    use super::*;

    fn lin(c: u8) -> f32 {
        let c = c as f32 / 255.0;
        if c <= 0.04045 {
            c / 12.92
        } else {
            ((c + 0.055) / 1.055).powf(2.4)
        }
    }
    fn luminance(c: eframe::egui::Color32) -> f32 {
        0.2126 * lin(c.r()) + 0.7152 * lin(c.g()) + 0.0722 * lin(c.b())
    }
    fn contrast(a: eframe::egui::Color32, b: eframe::egui::Color32) -> f32 {
        let (la, lb) = (luminance(a), luminance(b));
        (la.max(lb) + 0.05) / (la.min(lb) + 0.05)
    }

    /// R1: every text colour reaches 4.5:1 on every surface it sits on, and button text on its fills.
    #[test]
    fn text_colours_are_readable_on_their_surfaces() {
        for fg in [FG_BOLD, FG, FG_SUBTLE] {
            for bg in [GROUND_0, GROUND_5, GROUND_10, GROUND_15] {
                assert!(contrast(fg, bg) >= 4.5, "{fg:?} on {bg:?} is {:.2}", contrast(fg, bg));
            }
        }
        assert!(contrast(SIGNATURE_VIVID, GROUND_10) >= 4.5);
        assert!(contrast(ON_SIGNATURE, SIGNATURE) >= 4.5, "{:.2}", contrast(ON_SIGNATURE, SIGNATURE));
        assert!(contrast(ON_SIGNATURE, SIGNATURE_VIVID) >= 4.5);
        assert!(contrast(FG_BOLD, SIGNATURE_MUTED) >= 4.5, "{:.2}", contrast(FG_BOLD, SIGNATURE_MUTED));
        assert!(contrast(FG_BOLD, tone_fill(Tone::Critical)) >= 4.5);
        assert!(contrast(FG, tone_fill(Tone::Warning)) >= 4.5);
    }

    /// R1: nothing in the type scale is under 12 pt, body is 14.
    #[test]
    fn no_text_style_is_below_twelve_points() {
        let styles = text_styles();
        for (style, font) in &styles {
            assert!(font.size >= MIN_TEXT, "{style:?} is {} pt", font.size);
        }
        assert_eq!(styles[&eframe::egui::TextStyle::Body].size, 14.0);
        for size in [SIZE_SECTION, SIZE_META, SIZE_BODY, SIZE_ROW_TITLE, SIZE_METRIC, SIZE_BUTTON_MD, SIZE_BUTTON_SM] {
            assert!(size >= MIN_TEXT);
        }
    }

    /// R6: surfaces step instead of casting shadows, and no widget state grows on hover or press.
    #[test]
    fn no_shadows_and_no_hover_motion() {
        let v = visuals();
        assert_eq!(v.window_shadow, eframe::egui::epaint::Shadow::NONE);
        assert_eq!(v.popup_shadow, eframe::egui::epaint::Shadow::NONE);
        let w = &v.widgets;
        for (name, s) in [("noninteractive", &w.noninteractive), ("inactive", &w.inactive), ("hovered", &w.hovered), ("active", &w.active), ("open", &w.open)] {
            assert_eq!(s.expansion, 0.0, "{name} grows");
        }
        assert!(!v.indent_has_left_vline, "indents draw a rail");
    }

    #[test]
    fn the_embedded_fonts_register_with_every_family() {
        let defs = font_definitions();
        for family in [eframe::egui::FontFamily::Proportional, eframe::egui::FontFamily::Monospace, family_bold(), family_mono_label(), family_mono_log()] {
            assert!(defs.families.contains_key(&family), "{family:?}");
        }
        assert!(defs.font_data.contains_key("dm-600") && defs.font_data.contains_key("jb-800"));
    }
}
