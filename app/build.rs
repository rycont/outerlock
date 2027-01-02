fn main() {
    // The release decides the runtime sequence before it builds, so the binary
    // carries the number it will be published under instead of learning it from
    // whoever launched it. A local build has no sequence and embeds nothing.
    println!("cargo:rerun-if-env-changed=OUTERLOCK_RUNTIME_SEQUENCE");
    let sequence = std::env::var("OUTERLOCK_RUNTIME_SEQUENCE")
        .ok()
        .filter(|value| !value.is_empty() && value.chars().all(|c| c.is_ascii_digit()))
        .unwrap_or_default();
    println!("cargo:rustc-env=OUTERLOCK_BUILT_SEQUENCE={sequence}");
    slint_kit_build::compile("ui/app.slint").expect("compile Outerlock layout");
}
