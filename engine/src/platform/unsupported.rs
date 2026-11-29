//! Placeholder backend for macOS / Linux until their capture and encoder backends land
//! (ScreenCaptureKit + VideoToolbox on macOS, PipeWire + VAAPI on Linux).
//! The compositor, image and colour sources and screenshots work everywhere already.

use std::sync::Arc;

use crate::sources::FrameSlot;
use crate::{DisplayInfo, WindowInfo};

pub const SUPPORTED: bool = false;

fn not_yet(what: &str) -> String {
    format!("{what} isn't available on {} yet", std::env::consts::OS)
}

pub fn init_thread() {}

pub fn list_displays() -> Result<Vec<DisplayInfo>, String> {
    Ok(Vec::new())
}

pub struct DisplayCapture;

pub fn start_display_capture(_display_index: u32, _slot: Arc<FrameSlot>) -> Result<DisplayCapture, String> {
    Err(not_yet("Display capture"))
}

pub fn list_windows() -> Result<Vec<WindowInfo>, String> {
    Ok(Vec::new())
}

pub struct WindowFollower;

pub fn start_window_capture(_title: &str, _process: &str, _cursor: bool, _slot: Arc<FrameSlot>) -> Result<WindowFollower, String> {
    Err(not_yet("Window capture"))
}

pub fn start_game_capture(_auto: bool, _title: &str, _process: &str, _cursor: bool, _slot: Arc<FrameSlot>) -> Result<WindowFollower, String> {
    Err(not_yet("Game capture"))
}

#[derive(Clone, Debug)]
pub struct CameraInfo {
    pub id: String,
    pub name: String,
}

pub fn list_cameras() -> Result<Vec<CameraInfo>, String> {
    Ok(Vec::new())
}

pub struct Camera;

pub fn start_camera(_device: &str, _width: u32, _height: u32, _fps: u32, _slot: Arc<FrameSlot>) -> Result<Camera, String> {
    Err(not_yet("Camera capture"))
}

pub fn list_audio_apps() -> Vec<crate::AudioAppInfo> {
    Vec::new()
}

pub struct AppAudio;

pub fn start_app_audio(
    _exe: &str,
    _buffer: std::sync::Arc<std::sync::Mutex<std::collections::VecDeque<f32>>>,
    _error: std::sync::Arc<std::sync::Mutex<Option<String>>>,
) -> Result<AppAudio, String> {
    Err("App audio capture is only available on Windows for now".into())
}

pub fn audio_endpoint_names(ids: Vec<String>) -> Vec<String> {
    vec![String::new(); ids.len()]
}
