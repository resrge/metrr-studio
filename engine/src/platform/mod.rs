//! Platform backends. Each exposes the same functions; the rest of the engine only uses these.

#[cfg(windows)]
mod windows;
#[cfg(windows)]
mod windows_camera;
#[cfg(windows)]
pub use self::windows::*;
#[cfg(windows)]
pub use self::windows_camera::{list_cameras, start_camera};
#[cfg(windows)]
mod windows_endpoints;
#[cfg(windows)]
pub use self::windows_endpoints::audio_endpoint_names;
#[cfg(windows)]
mod windows_app_audio;
#[cfg(windows)]
pub use self::windows_app_audio::{list_audio_apps, start_app_audio, AppAudio};

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub use self::macos::*;
#[cfg(target_os = "macos")]
mod macos_camera;
#[cfg(target_os = "macos")]
pub use self::macos_camera::{list_cameras, start_camera};
#[cfg(target_os = "macos")]
mod macos_app_audio;
#[cfg(target_os = "macos")]
pub use self::macos_app_audio::{list_audio_apps, start_app_audio, AppAudio};

#[cfg(not(any(windows, target_os = "macos")))]
mod unsupported;
#[cfg(not(any(windows, target_os = "macos")))]
pub use self::unsupported::*;
