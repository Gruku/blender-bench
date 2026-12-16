// User intent: one way to render a window's draw step offscreen with the real theme, so snapshot tests never open a
// window, take focus or touch the mouse.
#![allow(dead_code)]
use bench_runner::ui::{apply_theme, GROUND_5};
use eframe::egui;
use egui_kittest::{Harness, HarnessBuilder};

/// A harness drawing "add" on the page colour. The theme (and so the fonts, which egui only applies from the next
/// frame) is installed on the first frame, which draws nothing.
pub fn harness_from<'a>(builder: HarnessBuilder, mut add: impl FnMut(&mut egui::Ui) + 'a) -> Harness<'a> {
    let mut ready = false;
    let mut h = builder.with_max_steps(8).build_ui(move |ui| {
        if !ready {
            apply_theme(ui.ctx());
            ready = true;
            return;
        }
        ui.painter().rect_filled(ui.max_rect(), 0.0, GROUND_5);
        egui::Frame::new().inner_margin(24.0).show(ui, |ui| {
            add(ui);
            ui.add_space(8.0);
        });
    });
    h.run();
    h
}

/// Renders offscreen through wgpu (for snapshots).
/// "width" is in the window's points; "ppp" is the zoom the picture is taken at (the station's default is 1.5).
pub fn harness<'a>(width: f32, height: f32, ppp: f32, add: impl FnMut(&mut egui::Ui) + 'a) -> Harness<'a> {
    harness_from(Harness::builder().with_size([width, height]).with_pixels_per_point(ppp).wgpu(), add)
}

/// No renderer: for behaviour tests that only query the widget tree.
pub fn harness_headless<'a>(width: f32, height: f32, add: impl FnMut(&mut egui::Ui) + 'a) -> Harness<'a> {
    harness_from(Harness::builder().with_size([width, height]), add)
}

/// Fits the harness to its content (so a tall page is captured whole), then compares with the committed PNG.
pub fn snap(h: &mut Harness<'_>, name: &str, results: &mut egui_kittest::SnapshotResults) {
    h.fit_contents();
    h.run();
    results.add(h.try_snapshot(name));
}
