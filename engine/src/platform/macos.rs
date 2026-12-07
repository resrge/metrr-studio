//! macOS backend (macOS 14.2 or later).
//!
//! Display, window and game capture: ScreenCaptureKit. Each frame (BGRA) is copied into the
//! source's `FrameSlot` while the source is visible, like the Windows backend.
//! Camera:    macos_camera.rs (AVFoundation).
//! App audio: macos_app_audio.rs (Core Audio process taps). Desktop audio needs nothing here:
//!            cpal records an output device on macOS through a process tap of its own.
//! Encoding:  cross-platform, in output.rs (FFmpeg; VideoToolbox is the hardware encoder).
//!
//! Screen capture needs the Screen & System Audio Recording permission. Without it macOS lists
//! no windows and refuses to capture; every entry point here says so instead of failing quietly.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use block2::RcBlock;
use dispatch2::{DispatchQueue, DispatchRetained};
use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2::{define_class, msg_send, AllocAnyThread, DefinedClass};
use objc2_core_foundation::CGRect;
use objc2_core_graphics::{
    CGDisplayBounds, CGDisplayCopyDisplayMode, CGDisplayIsBuiltin, CGDisplayMode, CGGetActiveDisplayList,
    CGPreflightScreenCaptureAccess, CGRequestScreenCaptureAccess,
};
use objc2_core_media::{CMSampleBuffer, CMTime};
use objc2_core_video::{
    kCVPixelFormatType_32BGRA, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, kCVReturnSuccess, CVPixelBuffer,
    CVPixelBufferGetBaseAddress, CVPixelBufferGetBaseAddressOfPlane, CVPixelBufferGetBytesPerRow,
    CVPixelBufferGetBytesPerRowOfPlane, CVPixelBufferGetHeight, CVPixelBufferGetPixelFormatType, CVPixelBufferGetWidth,
    CVPixelBufferLockBaseAddress, CVPixelBufferLockFlags, CVPixelBufferUnlockBaseAddress,
};
use objc2_foundation::{NSArray, NSError, NSObject, NSObjectProtocol};
use objc2_screen_capture_kit::{
    SCContentFilter, SCDisplay, SCShareableContent, SCStream, SCStreamConfiguration, SCStreamDelegate, SCStreamOutput,
    SCStreamOutputType, SCWindow,
};

use crate::compositor::PixelFormat;
use crate::sources::FrameSlot;
use crate::{DisplayInfo, WindowInfo};

pub const SUPPORTED: bool = true;

/// What to tell people when macOS hasn't allowed screen capture yet.
pub(super) const SCREEN_PERMISSION: &str =
    "Allow Metrr Studio in System Settings → Privacy & Security → Screen & System Audio Recording, then reopen Metrr";

pub fn init_thread() {}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// Objective-C objects we hand between our own threads. ScreenCaptureKit and AVFoundation
/// objects are safe to use from any thread; the bindings just don't say so.
pub(super) struct Sendable<T>(pub T);
unsafe impl<T> Send for Sendable<T> {}

pub(super) fn describe(error: &NSError) -> String {
    error.localizedDescription().to_string()
}

// ---------------------------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------------------------

/// Copy a BGRA or NV12 (video range) pixel buffer into `slot`. `captured` = the frame's capture
/// time in seconds, for even pacing (cameras); None shows it as soon as it arrives.
pub(super) fn write_pixel_buffer(slot: &FrameSlot, buffer: &CVPixelBuffer, captured: Option<f64>) {
    unsafe {
        if CVPixelBufferLockBaseAddress(buffer, CVPixelBufferLockFlags::ReadOnly) != kCVReturnSuccess {
            return;
        }
    }
    let (w, h) = (CVPixelBufferGetWidth(buffer), CVPixelBufferGetHeight(buffer));
    match CVPixelBufferGetPixelFormatType(buffer) {
        f if f == kCVPixelFormatType_32BGRA => {
            let base = CVPixelBufferGetBaseAddress(buffer).cast::<u8>().cast_const();
            let pitch = CVPixelBufferGetBytesPerRow(buffer);
            let row = w * 4;
            if !base.is_null() && pitch >= row {
                slot.write_at(w as u32, h as u32, PixelFormat::Bgra8, captured, |dst| {
                    dst.reserve(row * h);
                    for y in 0..h {
                        dst.extend_from_slice(unsafe { std::slice::from_raw_parts(base.add(y * pitch), row) });
                    }
                });
            }
        }
        f if f == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange && w % 2 == 0 && h % 2 == 0 => {
            let y_base = CVPixelBufferGetBaseAddressOfPlane(buffer, 0).cast::<u8>().cast_const();
            let uv_base = CVPixelBufferGetBaseAddressOfPlane(buffer, 1).cast::<u8>().cast_const();
            let (y_pitch, uv_pitch) = (CVPixelBufferGetBytesPerRowOfPlane(buffer, 0), CVPixelBufferGetBytesPerRowOfPlane(buffer, 1));
            if !y_base.is_null() && !uv_base.is_null() && y_pitch >= w && uv_pitch >= w {
                slot.write_at(w as u32, h as u32, PixelFormat::Nv12, captured, |dst| {
                    dst.reserve(w * h * 3 / 2);
                    for y in 0..h {
                        dst.extend_from_slice(unsafe { std::slice::from_raw_parts(y_base.add(y * y_pitch), w) });
                    }
                    for y in 0..h / 2 {
                        dst.extend_from_slice(unsafe { std::slice::from_raw_parts(uv_base.add(y * uv_pitch), w) });
                    }
                });
            }
        }
        _ => {}
    }
    unsafe {
        CVPixelBufferUnlockBaseAddress(buffer, CVPixelBufferLockFlags::ReadOnly);
    }
}

// ---------------------------------------------------------------------------------------------
// Displays
// ---------------------------------------------------------------------------------------------

fn active_displays() -> Vec<u32> {
    let mut ids = [0u32; 32];
    let mut count = 0u32;
    let err = unsafe { CGGetActiveDisplayList(ids.len() as u32, ids.as_mut_ptr(), &mut count) };
    if err.0 != 0 {
        return Vec::new();
    }
    ids[..count as usize].to_vec()
}

/// Pixel size (not points: a Retina screen is twice its "looks like" size) and refresh rate.
fn display_mode(id: u32) -> (u32, u32, u32) {
    match CGDisplayCopyDisplayMode(id) {
        Some(m) => (
            CGDisplayMode::pixel_width(Some(&m)) as u32,
            CGDisplayMode::pixel_height(Some(&m)) as u32,
            CGDisplayMode::refresh_rate(Some(&m)).round() as u32,
        ),
        None => {
            let b = CGDisplayBounds(id);
            (b.size.width as u32, b.size.height as u32, 0)
        }
    }
}

pub fn list_displays() -> Result<Vec<DisplayInfo>, String> {
    // The main display comes first, like Windows' primary monitor.
    Ok(active_displays()
        .into_iter()
        .enumerate()
        .map(|(i, id)| {
            let (width, height, refresh_rate) = display_mode(id);
            let name = if CGDisplayIsBuiltin(id) { "Built-in Display".to_string() } else { format!("Display {}", i + 1) };
            DisplayInfo { index: i as u32 + 1, name, width, height, refresh_rate }
        })
        .collect())
}

/// What can be captured right now (windows on other Spaces too: a fullscreen game has a Space of
/// its own). Asks for the permission the first
/// time (macOS shows its own prompt) and explains where to allow it after that.
pub(super) fn shareable_content() -> Result<Retained<SCShareableContent>, String> {
    if !CGPreflightScreenCaptureAccess() {
        CGRequestScreenCaptureAccess();
        return Err(SCREEN_PERMISSION.into());
    }
    let (tx, rx) = mpsc::channel::<Result<Sendable<Retained<SCShareableContent>>, String>>();
    let done = RcBlock::new(move |content: *mut SCShareableContent, error: *mut NSError| {
        let result = match unsafe { Retained::retain(content) } {
            Some(c) => Ok(Sendable(c)),
            None => Err(unsafe { error.as_ref() }.map_or_else(|| "macOS didn't list what can be captured".into(), describe)),
        };
        let _ = tx.send(result);
    });
    unsafe { SCShareableContent::getShareableContentExcludingDesktopWindows_onScreenWindowsOnly_completionHandler(true, false, &done) };
    match rx.recv_timeout(Duration::from_secs(5)) {
        Ok(r) => r.map(|s| s.0),
        Err(_) => Err("macOS took too long to list what can be captured".into()),
    }
}

// ---------------------------------------------------------------------------------------------
// One ScreenCaptureKit stream
// ---------------------------------------------------------------------------------------------

struct CaptureShared {
    slot: Arc<FrameSlot>,
    /// Set when the stream stops on its own (display gone, window closed, permission removed).
    closed: AtomicBool,
    /// Message for the source when it stops ("" = a follower handles it).
    closed_message: &'static str,
}

define_class!(
    // One object is both the frame receiver and the stream's delegate.
    #[unsafe(super(NSObject))]
    #[name = "MetrrScreenCaptureOutput"]
    #[ivars = Arc<CaptureShared>]
    struct StreamOutput;

    unsafe impl NSObjectProtocol for StreamOutput {}

    unsafe impl SCStreamOutput for StreamOutput {
        #[unsafe(method(stream:didOutputSampleBuffer:ofType:))]
        fn did_output(&self, _stream: &SCStream, sample: &CMSampleBuffer, kind: SCStreamOutputType) {
            let shared = self.ivars();
            // Nobody can see this source right now: skip the CPU copy.
            if kind != SCStreamOutputType::Screen || !shared.slot.is_active() {
                return;
            }
            // Idle frames (nothing changed) carry no picture; the last one stays up.
            if let Some(image) = unsafe { sample.image_buffer() } {
                write_pixel_buffer(&shared.slot, &image, None);
            }
        }
    }

    unsafe impl SCStreamDelegate for StreamOutput {
        #[unsafe(method(stream:didStopWithError:))]
        fn did_stop(&self, _stream: &SCStream, error: &NSError) {
            let shared = self.ivars();
            shared.closed.store(true, Ordering::Relaxed);
            if !shared.closed_message.is_empty() {
                let why = describe(error);
                shared.slot.set_error(Some(if why.is_empty() { shared.closed_message.into() } else { format!("{} ({why})", shared.closed_message) }));
            }
        }
    }
);

impl StreamOutput {
    fn new(shared: Arc<CaptureShared>) -> Retained<Self> {
        let this = Self::alloc().set_ivars(shared);
        unsafe { msg_send![super(this), init] }
    }
}

/// A running stream. Dropping it stops the capture.
struct Running {
    stream: Retained<SCStream>,
    _output: Retained<StreamOutput>,
    _queue: DispatchRetained<DispatchQueue>,
    shared: Arc<CaptureShared>,
    size: (u32, u32),
}

impl Drop for Running {
    fn drop(&mut self) {
        unsafe { self.stream.stopCaptureWithCompletionHandler(None) };
    }
}

/// Run a block-taking ScreenCaptureKit call and wait for its completion handler.
fn wait_for(call: impl FnOnce(&block2::DynBlock<dyn Fn(*mut NSError)>)) -> Result<(), String> {
    let (tx, rx) = mpsc::channel::<Option<String>>();
    let done = RcBlock::new(move |error: *mut NSError| {
        let _ = tx.send(unsafe { error.as_ref() }.map(describe));
    });
    call(&done);
    match rx.recv_timeout(Duration::from_secs(5)) {
        Ok(None) => Ok(()),
        Ok(Some(e)) => Err(e),
        Err(_) => Err("macOS didn't answer in time".into()),
    }
}

fn configuration(width: u32, height: u32, fps: u32, cursor: bool) -> Retained<SCStreamConfiguration> {
    unsafe {
        let config = SCStreamConfiguration::new();
        config.setWidth(width.max(2) as usize);
        config.setHeight(height.max(2) as usize);
        config.setMinimumFrameInterval(CMTime::new(1, fps.clamp(1, 240) as i32));
        config.setPixelFormat(kCVPixelFormatType_32BGRA);
        config.setShowsCursor(cursor);
        config.setQueueDepth(5);
        config.setScalesToFit(true);
        config
    }
}

fn start_stream(filter: &SCContentFilter, size: (u32, u32), fps: u32, cursor: bool, shared: Arc<CaptureShared>) -> Result<Running, String> {
    let config = configuration(size.0, size.1, fps, cursor);
    let output = StreamOutput::new(shared.clone());
    let queue = DispatchQueue::new("com.resrge.metrr.capture", None);
    let stream = unsafe {
        SCStream::initWithFilter_configuration_delegate(SCStream::alloc(), filter, &config, Some(ProtocolObject::from_ref(&*output)))
    };
    unsafe { stream.addStreamOutput_type_sampleHandlerQueue_error(ProtocolObject::from_ref(&*output), SCStreamOutputType::Screen, Some(&queue)) }
        .map_err(|e| format!("Couldn't start screen capture: {}", describe(&e)))?;
    wait_for(|done| unsafe { stream.startCaptureWithCompletionHandler(Some(done)) }).map_err(|e| format!("Couldn't start screen capture: {e}"))?;
    Ok(Running { stream, _output: output, _queue: queue, shared, size })
}

impl Running {
    /// Follow a window that changed size (the stream keeps its first size otherwise).
    fn resize(&mut self, size: (u32, u32), fps: u32, cursor: bool) {
        if size == self.size || size.0 < 2 || size.1 < 2 {
            return;
        }
        let config = configuration(size.0, size.1, fps, cursor);
        if wait_for(|done| unsafe { self.stream.updateConfiguration_completionHandler(&config, Some(done)) }).is_ok() {
            self.size = size;
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Display capture
// ---------------------------------------------------------------------------------------------

/// A running display capture. Dropping it stops the capture.
pub struct DisplayCapture {
    _running: Sendable<Running>,
}

pub fn start_display_capture(display_index: u32, slot: Arc<FrameSlot>) -> Result<DisplayCapture, String> {
    let ids = active_displays();
    let id = *ids
        .get((display_index as usize).wrapping_sub(1))
        .ok_or_else(|| format!("Display {display_index} not found"))?;
    let content = shareable_content()?;
    let displays = unsafe { content.displays() };
    let display: Retained<SCDisplay> = displays
        .iter()
        .find(|d| unsafe { d.displayID() } == id)
        .ok_or_else(|| format!("Display {display_index} can't be captured right now"))?;
    let filter = unsafe { SCContentFilter::initWithDisplay_excludingWindows(SCContentFilter::alloc(), &display, &NSArray::new()) };
    let (w, h, hz) = display_mode(id);
    let shared = Arc::new(CaptureShared {
        slot,
        closed: AtomicBool::new(false),
        closed_message: "The display went away (disconnected or mode change)",
    });
    let running = start_stream(&filter, (w, h), if hz >= 30 { hz } else { 60 }, true, shared)?;
    Ok(DisplayCapture { _running: Sendable(running) })
}

// ---------------------------------------------------------------------------------------------
// Window + game capture
// ---------------------------------------------------------------------------------------------

/// Our own windows never show up as capture targets.
fn is_own(window: &SCWindow) -> bool {
    let Some(app) = (unsafe { window.owningApplication() }) else { return true };
    if unsafe { app.processID() } as u32 == std::process::id() {
        return true;
    }
    let name = unsafe { app.applicationName() }.to_string().to_lowercase();
    let bundle = unsafe { app.bundleIdentifier() }.to_string().to_lowercase();
    name.contains("metrr") || bundle.contains("metrr") || name == "electron"
}

fn window_info(window: &SCWindow) -> Option<WindowInfo> {
    if is_own(window) || unsafe { window.windowLayer() } != 0 {
        return None;
    }
    let title = unsafe { window.title() }.map(|t| t.to_string()).unwrap_or_default().trim().to_string();
    let frame = unsafe { window.frame() };
    if title.is_empty() || frame.size.width < 40.0 || frame.size.height < 40.0 {
        return None;
    }
    let process = unsafe { window.owningApplication() }.map(|a| unsafe { a.applicationName() }.to_string())?;
    Some(WindowInfo { title, process })
}

/// Visible windows that can be captured.
pub fn list_windows() -> Result<Vec<WindowInfo>, String> {
    let content = shareable_content()?;
    let windows = unsafe { content.windows() };
    let mut out: Vec<WindowInfo> = windows.iter().filter_map(|w| window_info(&w)).collect();
    out.sort_by(|a, b| a.process.to_lowercase().cmp(&b.process.to_lowercase()).then(a.title.cmp(&b.title)));
    out.dedup_by(|a, b| a.title == b.title && a.process == b.process);
    Ok(out)
}

/// Find a window by app + exact title, then the app alone (titles change, e.g. a browser's
/// active tab), then by title alone.
fn find_window(content: &SCShareableContent, title: &str, process: &str) -> Option<Retained<SCWindow>> {
    let windows = unsafe { content.windows() };
    let info: Vec<(Retained<SCWindow>, WindowInfo)> = windows.iter().filter_map(|w| window_info(&w).map(|i| (w, i))).collect();
    let same_app = |i: &WindowInfo| !process.is_empty() && i.process.eq_ignore_ascii_case(process.trim_end_matches(".exe"));
    info.iter()
        .find(|(_, i)| same_app(i) && i.title == title)
        .or_else(|| info.iter().find(|(_, i)| same_app(i)))
        .or_else(|| info.iter().find(|(_, i)| !title.is_empty() && i.title == title))
        .map(|(w, _)| w.clone())
}

/// The front app's largest window, if it covers a whole display (fullscreen games).
fn fullscreen_front(content: &SCShareableContent) -> Option<Retained<SCWindow>> {
    let pid = front_app_pid()?;
    let windows = unsafe { content.windows() };
    let displays = unsafe { content.displays() };
    let covers = |f: CGRect| {
        displays.iter().any(|d| {
            let df = unsafe { d.frame() };
            f.size.width >= df.size.width && f.size.height >= df.size.height
        })
    };
    windows
        .iter()
        .filter(|w| unsafe { w.owningApplication() }.is_some_and(|a| unsafe { a.processID() } == pid) && !is_own(w) && unsafe { w.windowLayer() } == 0)
        .max_by(|a, b| {
            let (fa, fb) = unsafe { (a.frame(), b.frame()) };
            (fa.size.width * fa.size.height).total_cmp(&(fb.size.width * fb.size.height))
        })
        .filter(|w| covers(unsafe { w.frame() }))
}

fn front_app_pid() -> Option<i32> {
    use objc2_app_kit::NSWorkspace;
    let app = NSWorkspace::sharedWorkspace().frontmostApplication()?;
    Some(app.processIdentifier())
}

/// A window's size in pixels (it moves between Retina and non-Retina screens, and resizes).
fn window_pixels(filter: &SCContentFilter) -> (u32, u32) {
    let info = unsafe { SCShareableContent::infoForFilter(filter) };
    let (rect, scale) = unsafe { (info.contentRect(), f64::from(info.pointPixelScale())) };
    let even = |v: f64| ((v * scale).round() as u32 / 2 * 2).max(2);
    (even(rect.size.width), even(rect.size.height))
}

/// Keeps a window capture pointed at the right window: starts it when the window appears,
/// restarts it if the window is closed and reopened, follows its size, and (for games) follows
/// the fullscreen app in front.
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

const WINDOW_FPS: u32 = 60;

fn follow(
    find: impl Fn(&SCShareableContent) -> Option<Retained<SCWindow>> + Send + 'static,
    waiting: &'static str,
    cursor: bool,
    slot: Arc<FrameSlot>,
) -> Result<WindowFollower, String> {
    let stop = Arc::new(AtomicBool::new(false));
    let s = stop.clone();
    let thread = std::thread::Builder::new()
        .name("window-follow".into())
        .spawn(move || {
            let mut current: Option<(u32, Running)> = None;
            while !s.load(Ordering::Relaxed) {
                // Drop a capture whose window closed.
                if current.as_ref().is_some_and(|(_, r)| r.shared.closed.load(Ordering::Relaxed)) {
                    current = None;
                }
                match shareable_content() {
                    Err(e) => slot.set_error(Some(e)),
                    Ok(content) => match find(&content) {
                        Some(window) => {
                            let id = unsafe { window.windowID() };
                            let filter = unsafe { SCContentFilter::initWithDesktopIndependentWindow(SCContentFilter::alloc(), &window) };
                            let size = window_pixels(&filter);
                            match current.as_mut() {
                                Some((cur, running)) if *cur == id => running.resize(size, WINDOW_FPS, cursor),
                                _ => {
                                    current = None;
                                    let shared = Arc::new(CaptureShared { slot: slot.clone(), closed: AtomicBool::new(false), closed_message: "" });
                                    match start_stream(&filter, size, WINDOW_FPS, cursor, shared) {
                                        Ok(r) => {
                                            slot.set_error(None);
                                            current = Some((id, r));
                                        }
                                        Err(e) => slot.set_error(Some(e)),
                                    }
                                }
                            }
                        }
                        None if current.is_none() => slot.set_error(Some(waiting.into())),
                        None => {}
                    },
                }
                for _ in 0..10 {
                    if s.load(Ordering::Relaxed) {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
        })
        .map_err(|e| format!("Couldn't start window capture: {e}"))?;
    Ok(WindowFollower { stop, thread: Some(thread) })
}

pub fn start_window_capture(title: &str, process: &str, cursor: bool, slot: Arc<FrameSlot>) -> Result<WindowFollower, String> {
    let (t, p) = (title.to_string(), process.to_string());
    follow(move |c| find_window(c, &t, &p), "Waiting for the window to open", cursor, slot)
}

pub fn start_game_capture(auto: bool, title: &str, process: &str, cursor: bool, slot: Arc<FrameSlot>) -> Result<WindowFollower, String> {
    if auto {
        // Follow the fullscreen app in front; keep the last game while you switch away.
        let last: Mutex<Option<(i32, u32)>> = Mutex::new(None);
        follow(
            move |c| {
                let mut last = lock(&last);
                if let Some(w) = fullscreen_front(c) {
                    let pid = unsafe { w.owningApplication() }.map_or(0, |a| unsafe { a.processID() });
                    *last = Some((pid, unsafe { w.windowID() }));
                    return Some(w);
                }
                let (_, id) = (*last)?;
                let windows = unsafe { c.windows() };
                let found = windows.iter().find(|w| unsafe { w.windowID() } == id);
                if found.is_none() {
                    *last = None;
                }
                found
            },
            "Waiting for a fullscreen game",
            cursor,
            slot,
        )
    } else {
        start_window_capture(title, process, cursor, slot)
    }
}

/// Windows-only (WASAPI endpoint ids); macOS device names come straight from cpal.
pub fn audio_endpoint_names(ids: Vec<String>) -> Vec<String> {
    vec![String::new(); ids.len()]
}
