//! Windows backend.
//!
//! Display capture: Windows Graphics Capture (via `windows-capture`). Each frame is copied to
//!                  the CPU into a `FrameSlot`; the render thread uploads the newest one.
//!                  (Phase 1b replaces this copy with a shared GPU texture.)
//! Camera:          see windows_camera.rs (Media Foundation source reader).
//! Encoding/output: cross-platform, in output.rs (FFmpeg).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;

use windows_capture::capture::{CaptureControl, Context, GraphicsCaptureApiHandler};
use windows_capture::frame::Frame;
use windows_capture::graphics_capture_api::{GraphicsCaptureApi, InternalCaptureControl};
use windows_capture::monitor::Monitor;
use windows_capture::window::Window;
use windows_capture::settings::{
    ColorFormat, CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings, MinimumUpdateIntervalSettings,
    SecondaryWindowSettings, Settings,
};

use crate::compositor::PixelFormat;
use crate::sources::FrameSlot;
use crate::{DisplayInfo, WindowInfo};

pub const SUPPORTED: bool = true;

type HandlerError = Box<dyn std::error::Error + Send + Sync>;

/// Media Foundation / WinRT calls need the thread in the multithreaded apartment.
pub fn init_thread() {
    // S_FALSE ("already initialised") and RPC_E_CHANGED_MODE are both fine to ignore here.
    let _ = unsafe { windows::Win32::System::WinRT::RoInitialize(windows::Win32::System::WinRT::RO_INIT_MULTITHREADED) };
}

pub fn list_displays() -> Result<Vec<DisplayInfo>, String> {
    let monitors = Monitor::enumerate().map_err(|e| format!("Couldn't list displays: {e}"))?;
    Ok(monitors
        .iter()
        .enumerate()
        .map(|(i, m)| DisplayInfo {
            // Matches Monitor::from_index, which is 1-based over the same enumeration.
            index: i as u32 + 1,
            name: m
                .name()
                .ok()
                .filter(|n| !n.trim().is_empty())
                .unwrap_or_else(|| format!("Display {}", i + 1)),
            width: m.width().unwrap_or(0),
            height: m.height().unwrap_or(0),
            refresh_rate: m.refresh_rate().unwrap_or(0),
        })
        .collect())
}

// ---------------------------------------------------------------------------------------------
// Display capture
// ---------------------------------------------------------------------------------------------

struct CaptureShared {
    slot: Arc<FrameSlot>,
    /// Set when the captured display/window goes away.
    closed: AtomicBool,
    /// Message for the source when it goes away ("" = handled by a follower instead).
    closed_message: &'static str,
}

struct CaptureHandler {
    shared: Arc<CaptureShared>,
}

impl GraphicsCaptureApiHandler for CaptureHandler {
    type Flags = Arc<CaptureShared>;
    type Error = HandlerError;

    fn new(ctx: Context<Self::Flags>) -> Result<Self, Self::Error> {
        Ok(Self { shared: ctx.flags })
    }

    fn on_frame_arrived(&mut self, frame: &mut Frame, _control: InternalCaptureControl) -> Result<(), Self::Error> {
        // Nobody can see this display right now: skip the CPU copy.
        if !self.shared.slot.is_active() {
            return Ok(());
        }
        let mut buffer = frame.buffer()?;
        let (w, h, pitch) = (buffer.width(), buffer.height(), buffer.row_pitch() as usize);
        let raw = buffer.as_raw_buffer();
        let row = w as usize * 4;
        self.shared.slot.write(w, h, PixelFormat::Bgra8, |dst| {
            dst.reserve(row * h as usize);
            for y in 0..h as usize {
                dst.extend_from_slice(&raw[y * pitch..y * pitch + row]);
            }
        });
        Ok(())
    }

    fn on_closed(&mut self) -> Result<(), Self::Error> {
        self.shared.closed.store(true, Ordering::Relaxed);
        if !self.shared.closed_message.is_empty() {
            self.shared.slot.set_error(Some(self.shared.closed_message.into()));
        }
        Ok(())
    }
}

/// A running display capture. Dropping it stops the capture thread.
pub struct DisplayCapture {
    control: Option<CaptureControl<CaptureHandler, HandlerError>>,
}

impl Drop for DisplayCapture {
    fn drop(&mut self) {
        if let Some(control) = self.control.take() {
            let _ = control.stop();
        }
    }
}

pub fn start_display_capture(display_index: u32, slot: Arc<FrameSlot>) -> Result<DisplayCapture, String> {
    let monitor =
        Monitor::from_index(display_index as usize).map_err(|e| format!("Display {display_index} not found: {e}"))?;

    // Hide the yellow capture border where Windows allows it (Windows 11 / Server 2022+).
    let border = if GraphicsCaptureApi::is_border_settings_supported().unwrap_or(false) {
        DrawBorderSettings::WithoutBorder
    } else {
        DrawBorderSettings::Default
    };

    let shared = Arc::new(CaptureShared {
        slot,
        closed: AtomicBool::new(false),
        closed_message: "The display went away (disconnected or mode change)",
    });
    let settings = Settings::new(
        monitor,
        CursorCaptureSettings::WithCursor,
        border,
        SecondaryWindowSettings::Default,
        MinimumUpdateIntervalSettings::Default,
        DirtyRegionSettings::Default,
        ColorFormat::Bgra8,
        shared,
    );
    let control = CaptureHandler::start_free_threaded(settings)
        .map_err(|e| format!("Couldn't start display capture: {e:?}"))?;
    Ok(DisplayCapture { control: Some(control) })
}

// ---------------------------------------------------------------------------------------------
// Window + game capture
// ---------------------------------------------------------------------------------------------

/// Our own windows never show up as capture targets.
fn is_own_process(name: &str) -> bool {
    let n = name.to_lowercase();
    n.contains("metrr") || n == "electron.exe"
}

fn window_info(w: &Window) -> Option<WindowInfo> {
    // Skip Metrr's own windows *before* reading the title: reading the title of a window owned
    // by another thread of this process sends that thread a message, and if that thread is
    // waiting on us (Electron's main thread), both wait forever.
    if w.process_id().ok()? == std::process::id() || !w.is_valid() {
        return None;
    }
    let title = w.title().ok()?.trim().to_string();
    let process = w.process_name().ok()?;
    if title.is_empty() || is_own_process(&process) || !w.is_valid() {
        return None;
    }
    Some(WindowInfo { title, process })
}

/// Visible top-level windows that can be captured.
pub fn list_windows() -> Result<Vec<WindowInfo>, String> {
    let windows = Window::enumerate().map_err(|e| format!("Couldn't list windows: {e}"))?;
    let mut out: Vec<WindowInfo> = windows.iter().filter_map(window_info).collect();
    out.sort_by(|a, b| a.process.to_lowercase().cmp(&b.process.to_lowercase()).then(a.title.cmp(&b.title)));
    out.dedup_by(|a, b| a.title == b.title && a.process == b.process);
    Ok(out)
}

/// Find a window by executable + exact title, then executable alone (titles change, e.g. a
/// browser's active tab), then by title alone.
fn find_window(title: &str, process: &str) -> Option<Window> {
    let windows = Window::enumerate().ok()?;
    let info: Vec<(Window, WindowInfo)> = windows.into_iter().filter_map(|w| window_info(&w).map(|i| (w, i))).collect();
    let same_process = |i: &WindowInfo| !process.is_empty() && i.process.eq_ignore_ascii_case(process);
    info.iter()
        .find(|(_, i)| same_process(i) && i.title == title)
        .or_else(|| info.iter().find(|(_, i)| same_process(i)))
        .or_else(|| info.iter().find(|(_, i)| !title.is_empty() && i.title == title))
        .map(|(w, _)| *w)
}

/// The app in front, if it covers its whole monitor (fullscreen or borderless fullscreen).
fn fullscreen_foreground() -> Option<Window> {
    let w = Window::foreground().ok()?;
    let info = window_info(&w)?;
    if info.process.eq_ignore_ascii_case("explorer.exe") {
        return None;
    }
    let m = w.monitor()?;
    let (ww, wh) = (w.width().ok()?, w.height().ok()?);
    let (mw, mh) = (m.width().ok()? as i32, m.height().ok()? as i32);
    (ww >= mw && wh >= mh).then_some(w)
}

fn start_window_item(window: Window, cursor: bool, slot: Arc<FrameSlot>) -> Result<(CaptureControl<CaptureHandler, HandlerError>, Arc<CaptureShared>), String> {
    let border = if GraphicsCaptureApi::is_border_settings_supported().unwrap_or(false) {
        DrawBorderSettings::WithoutBorder
    } else {
        DrawBorderSettings::Default
    };
    let shared = Arc::new(CaptureShared { slot, closed: AtomicBool::new(false), closed_message: "" });
    let settings = Settings::new(
        window,
        if cursor { CursorCaptureSettings::WithCursor } else { CursorCaptureSettings::WithoutCursor },
        border,
        SecondaryWindowSettings::Default,
        MinimumUpdateIntervalSettings::Default,
        DirtyRegionSettings::Default,
        ColorFormat::Bgra8,
        shared.clone(),
    );
    let control = CaptureHandler::start_free_threaded(settings).map_err(|e| format!("Couldn't capture the window: {e:?}"))?;
    Ok((control, shared))
}

/// Keeps a window capture pointed at the right window: starts it when the window appears,
/// restarts it if the window is closed and reopened, and (for games) follows the fullscreen app.
pub struct WindowFollower {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Drop for WindowFollower {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

fn follow(find: impl Fn() -> Option<Window> + Send + 'static, waiting: &'static str, cursor: bool, slot: Arc<FrameSlot>) -> Result<WindowFollower, String> {
    let stop = Arc::new(AtomicBool::new(false));
    let s = stop.clone();
    let thread = std::thread::Builder::new()
        .name("window-follow".into())
        .spawn(move || {
            let mut current: Option<(usize, CaptureControl<CaptureHandler, HandlerError>, Arc<CaptureShared>)> = None;
            while !s.load(Ordering::Relaxed) {
                // Drop a capture whose window closed.
                if current.as_ref().is_some_and(|(_, _, sh)| sh.closed.load(Ordering::Relaxed)) {
                    if let Some((_, c, _)) = current.take() {
                        let _ = c.stop();
                    }
                }
                if let Some(target) = find() {
                    let hwnd = target.as_raw_hwnd() as usize;
                    if current.as_ref().map(|(h, ..)| *h) != Some(hwnd) {
                        if let Some((_, c, _)) = current.take() {
                            let _ = c.stop();
                        }
                        match start_window_item(target, cursor, slot.clone()) {
                            Ok((c, sh)) => {
                                slot.set_error(None);
                                current = Some((hwnd, c, sh));
                            }
                            Err(e) => slot.set_error(Some(e)),
                        }
                    }
                } else if current.is_none() {
                    slot.set_error(Some(waiting.into()));
                }
                for _ in 0..10 {
                    if s.load(Ordering::Relaxed) {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
            if let Some((_, c, _)) = current.take() {
                let _ = c.stop();
            }
        })
        .map_err(|e| format!("Couldn't start window capture: {e}"))?;
    Ok(WindowFollower { stop, thread: Some(thread) })
}

pub fn start_window_capture(title: &str, process: &str, cursor: bool, slot: Arc<FrameSlot>) -> Result<WindowFollower, String> {
    let (t, p) = (title.to_string(), process.to_string());
    follow(move || find_window(&t, &p), "Waiting for the window to open", cursor, slot)
}

pub fn start_game_capture(auto: bool, title: &str, process: &str, cursor: bool, slot: Arc<FrameSlot>) -> Result<WindowFollower, String> {
    if auto {
        // Follow the fullscreen app in front; keep the last game while you alt-tab away.
        let last: std::sync::Mutex<Option<Window>> = std::sync::Mutex::new(None);
        follow(
            move || {
                let mut last = last.lock().unwrap_or_else(|p| p.into_inner());
                if let Some(w) = fullscreen_foreground() {
                    *last = Some(w);
                }
                last.filter(|w| w.is_valid())
            },
            "Waiting for a fullscreen game",
            cursor,
            slot,
        )
    } else {
        start_window_capture(title, process, cursor, slot)
    }
}
