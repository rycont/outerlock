#[cfg(not(target_os = "android"))]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    outerlock::desktop_main()
}

#[cfg(target_os = "android")]
fn main() {}
