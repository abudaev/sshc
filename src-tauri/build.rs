fn main() {
    // "sitebridge": inline plugin whose two commands are the only ones site pages may call
    tauri_build::try_build(
        tauri_build::Attributes::new().plugin("sitebridge", tauri_build::InlinedPlugin::new().commands(&["notify", "hotkey"])),
    )
    .expect("tauri build");
}
