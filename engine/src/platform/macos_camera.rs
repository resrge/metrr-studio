//! Camera and capture-card capture on macOS with AVFoundation.
//!
//! The session delivers NV12 (video range, what the compositor's camera path expects). Each frame
//! is copied into the source's `FrameSlot` while the source is visible, stamped with its capture
//! time so it's shown at an even pace. If the camera disappears (unplugged, taken by another app)
//! the thread keeps retrying, like on Windows.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use block2::RcBlock;
use dispatch2::DispatchQueue;
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Bool, ProtocolObject};
use objc2::{define_class, msg_send, AllocAnyThread, DefinedClass};
use objc2_av_foundation::{
    AVAuthorizationStatus, AVCaptureConnection, AVCaptureDevice, AVCaptureDeviceDiscoverySession, AVCaptureDeviceFormat,
    AVCaptureDeviceInput, AVCaptureDevicePosition, AVCaptureDeviceTypeBuiltInWideAngleCamera,
    AVCaptureDeviceTypeContinuityCamera, AVCaptureDeviceTypeExternal, AVCaptureOutput, AVCaptureSession,
    AVCaptureVideoDataOutput, AVCaptureVideoDataOutputSampleBufferDelegate,
    AVMediaTypeVideo,
};
use objc2_core_media::{CMSampleBuffer, CMTime, CMVideoFormatDescriptionGetDimensions};
use objc2_core_video::{kCVPixelBufferPixelFormatTypeKey, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange};
use objc2_foundation::{NSArray, NSDictionary, NSNumber, NSObject, NSObjectProtocol, NSString};

use super::macos::{describe, write_pixel_buffer};
use crate::sources::FrameSlot;

const RETRY: Duration = Duration::from_secs(3);
const PERMISSION: &str = "Allow Metrr Studio in System Settings → Privacy & Security → Camera";

#[derive(Clone, Debug)]
pub struct CameraInfo {
    /// AVFoundation's unique id (stable across reconnects and restarts).
    pub id: String,
    pub name: String,
}

fn devices() -> Vec<Retained<AVCaptureDevice>> {
    unsafe {
        let types = NSArray::from_slice(&[AVCaptureDeviceTypeBuiltInWideAngleCamera, AVCaptureDeviceTypeExternal, AVCaptureDeviceTypeContinuityCamera]);
        let session = AVCaptureDeviceDiscoverySession::discoverySessionWithDeviceTypes_mediaType_position(
            &types,
            AVMediaTypeVideo,
            AVCaptureDevicePosition::Unspecified,
        );
        session.devices().to_vec()
    }
}

/// All cameras and capture cards (UVC capture cards like the Elgato 4K S show up as cameras).
pub fn list_cameras() -> Result<Vec<CameraInfo>, String> {
    Ok(devices()
        .iter()
        .map(|d| unsafe { CameraInfo { id: d.uniqueID().to_string(), name: d.localizedName().to_string() } })
        .collect())
}

/// Camera permission: asks the first time (macOS shows its prompt), then says where to allow it.
fn check_permission() -> Result<(), String> {
    let Some(video) = (unsafe { AVMediaTypeVideo }) else { return Ok(()) };
    match unsafe { AVCaptureDevice::authorizationStatusForMediaType(video) } {
        AVAuthorizationStatus::Authorized => Ok(()),
        AVAuthorizationStatus::NotDetermined => {
            let done = RcBlock::new(|_granted: Bool| {});
            unsafe { AVCaptureDevice::requestAccessForMediaType_completionHandler(video, &done) };
            Err("Waiting for camera permission".into())
        }
        _ => Err(PERMISSION.into()),
    }
}

define_class!(
    #[unsafe(super(NSObject))]
    #[name = "MetrrCameraOutput"]
    #[ivars = (Arc<FrameSlot>, bool)]
    struct CameraOutput;

    unsafe impl NSObjectProtocol for CameraOutput {}

    unsafe impl AVCaptureVideoDataOutputSampleBufferDelegate for CameraOutput {
        #[unsafe(method(captureOutput:didOutputSampleBuffer:fromConnection:))]
        fn did_output(&self, _output: &AVCaptureOutput, sample: &CMSampleBuffer, _connection: &AVCaptureConnection) {
            let (slot, pace) = self.ivars();
            if !slot.is_active() {
                return;
            }
            let Some(image) = (unsafe { sample.image_buffer() }) else { return };
            let ts = unsafe { sample.presentation_time_stamp().seconds() };
            let captured = (*pace && ts.is_finite() && ts > 0.0).then_some(ts);
            write_pixel_buffer(slot, &image, captured);
        }
    }
);

impl CameraOutput {
    fn new(slot: Arc<FrameSlot>, pace: bool) -> Retained<Self> {
        let this = Self::alloc().set_ivars((slot, pace));
        unsafe { msg_send![super(this), init] }
    }
}

/// The device's format closest to what was asked for (0 = "as good as possible"), and the frame
/// duration to run it at. Same scoring as the Windows backend.
///
/// The duration always comes from (or sits strictly inside) one of the format's own frame-rate
/// ranges: AVFoundation throws if asked for, say, 1/60 s on a camera whose range ends at 59.94.
fn choose_format(device: &AVCaptureDevice, want_w: u32, want_h: u32, want_fps: u32) -> Option<(Retained<AVCaptureDeviceFormat>, Option<CMTime>)> {
    let mut best: Option<(i64, Retained<AVCaptureDeviceFormat>)> = None;
    for format in unsafe { device.formats() }.iter() {
        let dims = unsafe { CMVideoFormatDescriptionGetDimensions(&format.formatDescription()) };
        let (w, h) = (dims.width.max(0) as u32, dims.height.max(0) as u32);
        let ranges = unsafe { format.videoSupportedFrameRateRanges() };
        let max_fps = ranges.iter().map(|r| unsafe { r.maxFrameRate() }).fold(0.0, f64::max);
        let area = i64::from(w) * i64::from(h);
        let mut score = if want_w > 0 && want_h > 0 {
            -(i64::from(w) - i64::from(want_w)).abs() * 1000 - (i64::from(h) - i64::from(want_h)).abs() * 1000
        } else {
            area / 100
        };
        score += if want_fps > 0 { -((max_fps.min(f64::from(want_fps)) - f64::from(want_fps)).abs() * 100.0) as i64 } else { (max_fps * 10.0) as i64 };
        if best.as_ref().is_none_or(|(s, _)| score > *s) {
            best = Some((score, format));
        }
    }
    let (_, format) = best?;
    let ranges = unsafe { format.videoSupportedFrameRateRanges() };
    let want = f64::from(want_fps);
    let duration = if want_fps > 0 {
        match ranges.iter().find(|r| unsafe { r.minFrameRate() <= want + 0.01 && want <= r.maxFrameRate() + 0.6 }) {
            // At (or a hair above) the top of the range: the range's own fastest duration.
            Some(r) if want >= unsafe { r.maxFrameRate() } - 0.6 => Some(unsafe { r.minFrameDuration() }),
            // Comfortably inside it.
            Some(_) => Some(unsafe { CMTime::new(1, want_fps as i32) }),
            None => None,
        }
    } else {
        None
    };
    // Nothing matched (or "as fast as possible"): the fastest range the format has.
    let duration = duration.or_else(|| {
        ranges
            .iter()
            .max_by(|a, b| unsafe { a.maxFrameRate().total_cmp(&b.maxFrameRate()) })
            .map(|r| unsafe { r.minFrameDuration() })
    });
    Some((format, duration))
}

struct Session {
    session: Retained<AVCaptureSession>,
    device: Retained<AVCaptureDevice>,
    _output: Retained<AVCaptureVideoDataOutput>,
    _delegate: Retained<CameraOutput>,
}

impl Drop for Session {
    fn drop(&mut self) {
        // Turns the camera (and its light) off and frees it for other apps.
        unsafe { self.session.stopRunning() };
    }
}

/// Open the camera. AVFoundation reports some problems by throwing Objective-C exceptions, which
/// would otherwise end Metrr: any it throws while setting up becomes an error on the source.
fn open(id: &str, want_w: u32, want_h: u32, want_fps: u32, slot: &Arc<FrameSlot>, pace: bool) -> Result<Session, String> {
    match objc2::exception::catch(std::panic::AssertUnwindSafe(|| open_inner(id, want_w, want_h, want_fps, slot, pace))) {
        Ok(result) => result,
        Err(exception) => {
            let why = exception.map_or_else(|| "unknown reason".to_string(), |e| format!("{e:?}"));
            eprintln!("camera: AVFoundation refused the setup: {why}");
            Err("The camera refused Metrr's settings; try another resolution or frame rate".into())
        }
    }
}

fn open_inner(id: &str, want_w: u32, want_h: u32, want_fps: u32, slot: &Arc<FrameSlot>, pace: bool) -> Result<Session, String> {
    check_permission()?;
    let device = unsafe { AVCaptureDevice::deviceWithUniqueID(&NSString::from_str(id)) }
        .or_else(|| devices().into_iter().find(|d| unsafe { d.localizedName() }.to_string() == id))
        .ok_or("Camera not connected")?;
    let input = unsafe { AVCaptureDeviceInput::deviceInputWithDevice_error(&device) }
        .map_err(|e| format!("Couldn't open the camera (in use by another app?): {}", describe(&e)))?;

    let session = unsafe { AVCaptureSession::new() };
    let output = unsafe { AVCaptureVideoDataOutput::new() };
    let delegate = CameraOutput::new(slot.clone(), pace);
    let queue = DispatchQueue::new("com.resrge.metrr.camera", None);
    unsafe {
        session.beginConfiguration();
        if !session.canAddInput(&input) {
            session.commitConfiguration();
            return Err("The camera can't be used right now".into());
        }
        session.addInput(&input);

        // NV12, video range: what the compositor's camera path converts on the GPU.
        let key: &NSString = &*(kCVPixelBufferPixelFormatTypeKey as *const _ as *const NSString);
        let value = NSNumber::new_u32(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange);
        let settings = NSDictionary::<NSString, AnyObject>::from_slices(&[key], &[&*value as &AnyObject]);
        output.setVideoSettings(Some(&settings));
        output.setAlwaysDiscardsLateVideoFrames(true);
        output.setSampleBufferDelegate_queue(Some(ProtocolObject::from_ref(&*delegate)), Some(&queue));
        if !session.canAddOutput(&output) {
            session.commitConfiguration();
            return Err("The camera can't be used right now".into());
        }
        session.addOutput(&output);
        // (No session preset: setting the device's format below makes the format decide, and
        // AVFoundation throws if an app sets the "input priority" preset itself on macOS.)

        if let Some((format, duration)) = choose_format(&device, want_w, want_h, want_fps) {
            if device.lockForConfiguration().is_ok() {
                // A driver that rejects the format must not take Metrr down: catch AVFoundation's
                // exception and run the camera at its default instead.
                let applied = objc2::exception::catch(std::panic::AssertUnwindSafe(|| {
                    device.setActiveFormat(&format);
                    if let Some(d) = duration {
                        device.setActiveVideoMinFrameDuration(d);
                        device.setActiveVideoMaxFrameDuration(d);
                    }
                }));
                device.unlockForConfiguration();
                if applied.is_err() {
                    eprintln!("camera: the chosen format was refused; using the camera's default");
                }
            }
        }
        session.commitConfiguration();
        session.startRunning();
    }
    if !unsafe { session.isRunning() } {
        return Err("The camera didn't start (in use by another app?)".into());
    }
    Ok(Session { session, device, _output: output, _delegate: delegate })
}

fn camera_thread(device: String, width: u32, height: u32, fps: u32, slot: Arc<FrameSlot>, stop: Arc<AtomicBool>) {
    let pace = std::env::var("METRR_CAMERA_PACING").map_or(true, |v| v != "0");
    let wait = |d: Duration| {
        let until = Instant::now() + d;
        while !stop.load(Ordering::Relaxed) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(50));
        }
    };
    while !stop.load(Ordering::Relaxed) {
        match open(&device, width, height, fps, &slot, pace) {
            Ok(session) => {
                slot.set_error(None);
                while !stop.load(Ordering::Relaxed) {
                    std::thread::sleep(Duration::from_millis(200));
                    let (connected, running) = unsafe { (session.device.isConnected(), session.session.isRunning()) };
                    if !connected {
                        slot.set_error(Some("Camera disconnected".into()));
                        break;
                    }
                    if !running {
                        slot.set_error(Some("The camera stopped (taken by another app?)".into()));
                        break;
                    }
                }
                drop(session);
            }
            Err(e) => slot.set_error(Some(e)),
        }
        wait(RETRY);
    }
}

/// A running camera. Dropping it stops the camera (and turns its light off).
pub struct Camera {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Drop for Camera {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(t) = self.thread.take() {
            // Never let a stuck driver freeze Metrr (or keep it from quitting).
            let until = Instant::now() + Duration::from_secs(2);
            while !t.is_finished() && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(10));
            }
            if t.is_finished() {
                let _ = t.join();
            }
        }
    }
}

pub fn start_camera(device: &str, width: u32, height: u32, fps: u32, slot: Arc<FrameSlot>) -> Result<Camera, String> {
    let stop = Arc::new(AtomicBool::new(false));
    let (d, s) = (device.to_string(), stop.clone());
    let thread = std::thread::Builder::new()
        .name("camera".into())
        .spawn(move || camera_thread(d, width, height, fps, slot, s))
        .map_err(|e| format!("Couldn't start the camera thread: {e}"))?;
    Ok(Camera { stop, thread: Some(thread) })
}
