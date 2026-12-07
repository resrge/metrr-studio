fn main() {
    napi_build::setup();
    // macOS: FFmpeg's dylibs ship next to engine.node (their install names are @rpath/…).
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rustc-link-arg=-Wl,-rpath,@loader_path");
    }
}
