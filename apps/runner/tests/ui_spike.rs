// User intent: proof that this PC can render egui offscreen (no window, no focus, no mouse); the snapshot tests rely on it.
#![cfg(windows)]
use egui_kittest::Harness;

#[test]
#[ignore = "needs a wgpu adapter"]
fn offscreen_wgpu_renders_pixels() {
    let mut h = Harness::builder().with_size([300.0, 120.0]).wgpu().build_ui(|ui| {
        let _ = ui.button("Restart console");
    });
    h.run();
    let image = h.render().expect("offscreen render");
    assert_eq!(image.dimensions(), (300, 120));
    assert!(image.pixels().any(|p| p.0[..3] != image.get_pixel(299, 119).0[..3]), "nothing was drawn");
}
