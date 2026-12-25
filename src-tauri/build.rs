fn main() {
    // Google Play requires 16 KB ELF segment alignment for 64-bit Android libraries
    // targeting API 35+. NDK r27 defaults to 4 KB, so pass the linker flag explicitly.
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let target_arch = std::env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
    if target_os == "android" && matches!(target_arch.as_str(), "aarch64" | "x86_64") {
        println!("cargo:rustc-cdylib-link-arg=-Wl,-z,max-page-size=16384");
    }
    tauri_build::build()
}
