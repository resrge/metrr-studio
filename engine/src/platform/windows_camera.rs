//! Camera capture on Windows with Media Foundation's source reader.
//!
//! The reader decodes whatever the camera sends (NV12, YUY2, MJPEG…) and converts it to RGB32
//! (BGRX) for us. Each frame is copied into the source's `FrameSlot` while the source is visible.
//! If the camera disappears (unplugged, taken by another app) the thread keeps retrying.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use windows::core::{GUID, HSTRING, PWSTR};
use windows::Win32::Foundation::HMODULE;
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11Multithread, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_CREATE_DEVICE_VIDEO_SUPPORT, D3D11_SDK_VERSION,
};
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::Com::{CoInitializeEx, CoTaskMemFree, COINIT_MULTITHREADED};

use crate::compositor::PixelFormat;
use crate::sources::FrameSlot;

const STREAM: u32 = MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32;
const RETRY: Duration = Duration::from_secs(3);

#[derive(Clone, Debug)]
pub struct CameraInfo {
    /// Stable id (the device's symbolic link).
    pub id: String,
    pub name: String,
}

fn init_mf() -> Result<(), String> {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET).map_err(|e| format!("Media Foundation didn't start: {e}"))
    }
}

unsafe fn allocated_string(activate: &IMFActivate, key: &GUID) -> Option<String> {
    let mut value = PWSTR::null();
    let mut len = 0u32;
    activate.GetAllocatedString(key, &mut value, &mut len).ok()?;
    let s = value.to_string().ok();
    CoTaskMemFree(Some(value.0 as *const _));
    s
}

/// All video capture devices, in system order.
unsafe fn enumerate() -> Result<Vec<(CameraInfo, IMFActivate)>, String> {
    let mut attrs: Option<IMFAttributes> = None;
    MFCreateAttributes(&mut attrs, 1).map_err(|e| e.to_string())?;
    let attrs = attrs.ok_or("No attributes")?;
    attrs
        .SetGUID(&MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE, &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_GUID)
        .map_err(|e| e.to_string())?;

    let mut list: *mut Option<IMFActivate> = std::ptr::null_mut();
    let mut count = 0u32;
    MFEnumDeviceSources(&attrs, &mut list, &mut count).map_err(|e| format!("Couldn't list cameras: {e}"))?;

    let mut out = Vec::new();
    for i in 0..count as usize {
        if let Some(activate) = (*list.add(i)).take() {
            let name = allocated_string(&activate, &MF_DEVSOURCE_ATTRIBUTE_FRIENDLY_NAME).unwrap_or_else(|| "Camera".into());
            let id = allocated_string(&activate, &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_SYMBOLIC_LINK).unwrap_or_else(|| name.clone());
            out.push((CameraInfo { id, name }, activate));
        }
    }
    if !list.is_null() {
        CoTaskMemFree(Some(list as *const _));
    }
    Ok(out)
}

pub fn list_cameras() -> Result<Vec<CameraInfo>, String> {
    init_mf()?;
    unsafe { Ok(enumerate()?.into_iter().map(|(info, _)| info).collect()) }
}

fn unpack(v: u64) -> (u32, u32) {
    ((v >> 32) as u32, v as u32)
}

/// Pick the native mode closest to what was asked for (0 = "as good as possible").
unsafe fn choose_native_type(reader: &IMFSourceReader, want_w: u32, want_h: u32, want_fps: u32) -> Option<IMFMediaType> {
    let mut best: Option<(i64, IMFMediaType)> = None;
    for i in 0.. {
        let Ok(mt) = reader.GetNativeMediaType(STREAM, i) else { break };
        let Ok(size) = mt.GetUINT64(&MF_MT_FRAME_SIZE) else { continue };
        let (w, h) = unpack(size);
        let fps = mt
            .GetUINT64(&MF_MT_FRAME_RATE)
            .ok()
            .map(unpack)
            .map(|(n, d)| if d == 0 { 0.0 } else { f64::from(n) / f64::from(d) })
            .unwrap_or(0.0);

        let area = i64::from(w) * i64::from(h);
        let mut score = if want_w > 0 && want_h > 0 {
            // Exact size first, then nearest size.
            -(i64::from(w) - i64::from(want_w)).abs() * 1000 - (i64::from(h) - i64::from(want_h)).abs() * 1000
        } else {
            area / 100
        };
        score += if want_fps > 0 { -((fps - f64::from(want_fps)).abs() * 100.0) as i64 } else { (fps * 10.0) as i64 };
        if best.as_ref().is_none_or(|(s, _)| score > *s) {
            best = Some((score, mt));
        }
    }
    best.map(|(_, mt)| mt)
}

/// The open device, shared with `Camera` so stopping can shut it down from another thread:
/// that wakes a `ReadSample` that is waiting for a frame that never comes (a capture card with no
/// signal, or one another app took), and releases the device for other apps right away.
#[derive(Clone, Default)]
struct Device(Arc<Mutex<Option<SendSource>>>);
struct SendSource(IMFMediaSource);
// Media Foundation sources are free-threaded; Shutdown may be called from any thread.
unsafe impl Send for SendSource {}

impl Device {
    fn set(&self, source: Option<IMFMediaSource>) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = source.map(SendSource);
    }
    /// Release the device (idempotent).
    fn shutdown(&self) {
        if let Some(s) = self.0.lock().unwrap_or_else(|e| e.into_inner()).take() {
            unsafe {
                let _ = s.0.Shutdown();
            }
        }
    }
}

struct Reader {
    reader: IMFSourceReader,
    width: u32,
    height: u32,
    stride: i32,
    /// Frames closer together than this are skipped (the camera may run faster than asked,
    /// e.g. a capture card at 60 fps that another app controls).
    min_interval: Duration,
    /// Kept alive for the reader's GPU conversion.
    _gpu: Option<IMFDXGIDeviceManager>,
    /// Frames arrive as NV12 and go to the GPU as they are (converted there, like OBS).
    nv12: bool,
}

/// A Direct3D 11 device for Media Foundation, so the reader converts and scales on the GPU.
unsafe fn gpu_manager() -> Result<IMFDXGIDeviceManager, String> {
    let mut device: Option<ID3D11Device> = None;
    D3D11CreateDevice(
        None,
        D3D_DRIVER_TYPE_HARDWARE,
        HMODULE::default(),
        D3D11_CREATE_DEVICE_VIDEO_SUPPORT | D3D11_CREATE_DEVICE_BGRA_SUPPORT,
        None,
        D3D11_SDK_VERSION,
        Some(&mut device),
        None,
        None,
    )
    .map_err(|e| e.to_string())?;
    let device = device.ok_or("no device")?;
    // Media Foundation uses the device from its own threads.
    if let Ok(mt) = windows::core::Interface::cast::<ID3D11Multithread>(&device) {
        let _ = mt.SetMultithreadProtected(true);
    }
    let mut token = 0u32;
    let mut manager: Option<IMFDXGIDeviceManager> = None;
    MFCreateDXGIDeviceManager(&mut token, &mut manager).map_err(|e| e.to_string())?;
    let manager = manager.ok_or("no manager")?;
    manager.ResetDevice(&device, token).map_err(|e| e.to_string())?;
    Ok(manager)
}

/// The size to deliver: what was asked for (keeping the camera's shape), never larger than the
/// camera sends. `0` asks for the camera's own size.
fn target_size(native: (u32, u32), want_w: u32, want_h: u32) -> (u32, u32) {
    let (nw, nh) = native;
    if want_w == 0 || want_h == 0 || nw == 0 || nh == 0 || (nw <= want_w && nh <= want_h) {
        return (nw, nh);
    }
    let k = (want_w as f64 / nw as f64).min(want_h as f64 / nh as f64);
    let even = |v: f64| ((v.round() as u32) & !1).max(2);
    (even(nw as f64 * k), even(nh as f64 * k))
}

unsafe fn open(device: &str, want_w: u32, want_h: u32, want_fps: u32, held: &Device) -> Result<Reader, String> {
    let cameras = enumerate()?;
    let (info, activate) = cameras
        .into_iter()
        .find(|(info, _)| device.is_empty() || info.id == device || info.name == device)
        .ok_or_else(|| if device.is_empty() { "No camera found".to_string() } else { "Camera not connected".to_string() })?;
    let info_id = info.id.clone();

    // Shared mode first: Metrr reads frames alongside another app that has the device (Elgato
    // Studio, Teams…) instead of taking it away. If the device or Windows can't share, open it
    // the classic way (Metrr in control of it).
    let source: IMFMediaSource = match open_shared(&info_id) {
        Ok(s) => s,
        Err(_) => activate.ActivateObject().map_err(|e| format!("Couldn't open the camera (in use by another app?): {e}"))?,
    };
    // From here the device is ours: remember it so it's always released, even on an error below.
    held.set(Some(source.clone()));

    // Best: NV12 straight from the device, converted to RGB by Metrr's renderer on the GPU (what
    // OBS does; a 4K60 card is ~12 MB a frame with no conversion on the CPU). Otherwise RGB made
    // by Windows' video processor on the GPU, and last of all on the CPU.
    if let Ok(r) = make_reader(&source, want_w, want_h, want_fps, None, true) {
        return Ok(r);
    }
    match gpu_manager().and_then(|m| make_reader(&source, want_w, want_h, want_fps, Some(m), false)) {
        Ok(r) => Ok(r),
        Err(_) => make_reader(&source, want_w, want_h, want_fps, None, false),
    }
}

unsafe fn make_reader(
    source: &IMFMediaSource,
    want_w: u32,
    want_h: u32,
    want_fps: u32,
    gpu: Option<IMFDXGIDeviceManager>,
    nv12: bool,
) -> Result<Reader, String> {
    let mut attrs: Option<IMFAttributes> = None;
    MFCreateAttributes(&mut attrs, 3).map_err(|e| e.to_string())?;
    let attrs = attrs.ok_or("No attributes")?;
    if let Some(manager) = &gpu {
        attrs.SetUnknown(&MF_SOURCE_READER_D3D_MANAGER, manager).map_err(|e| e.to_string())?;
        attrs.SetUINT32(&MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, 1).map_err(|e| e.to_string())?;
    }
    // Advanced processing converts *and* scales (the basic one only converts).
    attrs.SetUINT32(&MF_SOURCE_READER_ENABLE_ADVANCED_VIDEO_PROCESSING, 1).map_err(|e| e.to_string())?;

    let reader = MFCreateSourceReaderFromMediaSource(source, &attrs).map_err(|e| format!("Couldn't read the camera: {e}"))?;

    // Ask for the closest mode (ignored in shared mode, where the controlling app decides).
    if let Some(native) = choose_native_type(&reader, want_w, want_h, want_fps) {
        let _ = reader.SetCurrentMediaType(STREAM, None, &native);
    }
    let native = reader.GetCurrentMediaType(STREAM).map_err(|e| e.to_string())?;
    let native_size = native.GetUINT64(&MF_MT_FRAME_SIZE).map(unpack).unwrap_or((0, 0));
    // NV12 goes at the camera's own size (the renderer scales for free); RGB is scaled down here.
    let (tw, th) = if nv12 { native_size } else { target_size(native_size, want_w, want_h) };
    if nv12 && (tw % 2 != 0 || th % 2 != 0) {
        return Err("odd frame size".into());
    }

    let out = MFCreateMediaType().map_err(|e| e.to_string())?;
    out.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video).map_err(|e| e.to_string())?;
    out.SetGUID(&MF_MT_SUBTYPE, if nv12 { &MFVideoFormat_NV12 } else { &MFVideoFormat_RGB32 }).map_err(|e| e.to_string())?;
    if tw > 0 && th > 0 {
        out.SetUINT64(&MF_MT_FRAME_SIZE, ((tw as u64) << 32) | th as u64).map_err(|e| e.to_string())?;
    }
    if let Ok(rate) = native.GetUINT64(&MF_MT_FRAME_RATE) {
        let _ = out.SetUINT64(&MF_MT_FRAME_RATE, rate);
    }
    let _ = out.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32);
    reader
        .SetCurrentMediaType(STREAM, None, &out)
        .map_err(|e| format!("The camera's format can't be converted: {e}"))?;

    let current = reader.GetCurrentMediaType(STREAM).map_err(|e| e.to_string())?;
    let (width, height) = unpack(current.GetUINT64(&MF_MT_FRAME_SIZE).map_err(|e| e.to_string())?);
    // RGB formats are bottom-up unless the type says otherwise (negative stride = bottom-up).
    let stride = current.GetUINT32(&MF_MT_DEFAULT_STRIDE).map(|s| s as i32).unwrap_or(-(width as i32 * 4));
    let min_interval = if want_fps > 0 { Duration::from_secs_f64(0.9 / want_fps as f64) } else { Duration::ZERO };
    Ok(Reader { reader, width, height, stride, min_interval, _gpu: gpu, nv12 })
}

/// Open a camera through Windows' Frame Server in shared mode (Windows 10 1809+).
unsafe fn open_shared(symbolic_link: &str) -> Result<IMFMediaSource, String> {
    let group = MFCreateSensorGroup(&HSTRING::from(symbolic_link)).map_err(|e| e.to_string())?;
    let count = group.GetSensorDeviceCount().map_err(|e| e.to_string())?;
    if count == 0 {
        return Err("no sensor".into());
    }
    for i in 0..count {
        let device = group.GetSensorDevice(i).map_err(|e| e.to_string())?;
        device.SetSensorDeviceMode(MFSensorDeviceMode_Shared).map_err(|e| e.to_string())?;
    }
    group.CreateMediaSource().map_err(|e| e.to_string())
}

/// Copy one sample into the slot as top-down BGRA.
/// Copy an NV12 sample into the slot: Y rows, then UV rows, tightly packed. Devices often pad
/// the Y plane (1080 rows stored as 1088), so where UV starts is worked out from the buffer size.
unsafe fn copy_nv12(r: &Reader, buffer: &IMFMediaBuffer, slot: &FrameSlot, ts: Option<f64>) -> Result<(), String> {
    let (w, h) = (r.width as usize, r.height as usize);
    let fill = |scan0: *const u8, pitch: usize, avail: usize| -> bool {
        if pitch < w || pitch == 0 {
            return false;
        }
        let rows = avail / pitch;
        let y_rows = (rows * 2 / 3).max(h);
        if pitch * y_rows + pitch * (h / 2) > avail {
            return false;
        }
        let uv0 = scan0.add(pitch * y_rows);
        slot.write_at(w as u32, h as u32, PixelFormat::Nv12, ts, |dst| {
            dst.reserve(w * h * 3 / 2);
            for y in 0..h {
                dst.extend_from_slice(std::slice::from_raw_parts(scan0.add(y * pitch), w));
            }
            for y in 0..h / 2 {
                dst.extend_from_slice(std::slice::from_raw_parts(uv0.add(y * pitch), w));
            }
        });
        true
    };
    if let Ok(b2) = windows::core::Interface::cast::<IMF2DBuffer2>(buffer) {
        let (mut scan0, mut pitch, mut start, mut len) = (std::ptr::null_mut::<u8>(), 0i32, std::ptr::null_mut::<u8>(), 0u32);
        if b2.Lock2DSize(MF2DBuffer_LockFlags_Read, &mut scan0, &mut pitch, &mut start, &mut len).is_ok() {
            let used = (scan0 as usize).saturating_sub(start as usize);
            let ok = pitch > 0 && fill(scan0, pitch as usize, (len as usize).saturating_sub(used));
            let _ = b2.Unlock2D();
            if ok {
                return Ok(());
            }
        }
    }
    let mut data: *mut u8 = std::ptr::null_mut();
    let mut len = 0u32;
    buffer.Lock(&mut data, None, Some(&mut len)).map_err(|e| e.to_string())?;
    let ok = fill(data, w, len as usize);
    let _ = buffer.Unlock();
    if ok { Ok(()) } else { Err("NV12 frame smaller than expected".into()) }
}

/// `ts`: the device's capture time in seconds, for even frame pacing.
unsafe fn copy_sample(r: &Reader, sample: &IMFSample, slot: &FrameSlot, ts: Option<f64>) -> Result<(), String> {
    let buffer = sample.ConvertToContiguousBuffer().map_err(|e| e.to_string())?;
    if r.nv12 {
        return copy_nv12(r, &buffer, slot, ts);
    }
    let (w, h) = (r.width, r.height);
    let row = w as usize * 4;

    let fill = |scan0: *const u8, pitch: isize| {
        slot.write_at(w, h, PixelFormat::Bgra8, ts, |dst| {
            dst.reserve(row * h as usize);
            for y in 0..h as isize {
                let src = std::slice::from_raw_parts(scan0.offset(y * pitch), row);
                dst.extend_from_slice(src);
            }
        });
    };

    // 2D buffers tell us exactly where the top row is and the pitch (negative if bottom-up).
    if let Ok(b2d) = windows::core::Interface::cast::<IMF2DBuffer>(&buffer) {
        let mut scan0: *mut u8 = std::ptr::null_mut();
        let mut pitch = 0i32;
        if b2d.Lock2D(&mut scan0, &mut pitch).is_ok() {
            fill(scan0, pitch as isize);
            let _ = b2d.Unlock2D();
            return Ok(());
        }
    }

    let mut data: *mut u8 = std::ptr::null_mut();
    let mut len = 0u32;
    buffer.Lock(&mut data, None, Some(&mut len)).map_err(|e| e.to_string())?;
    let stride = r.stride as isize;
    let needed = stride.unsigned_abs() * h as usize;
    if (len as usize) >= needed {
        let scan0 = if stride < 0 { data.offset(-stride * (h as isize - 1)) } else { data };
        fill(scan0, stride);
    }
    let _ = buffer.Unlock();
    Ok(())
}

fn camera_thread(device: String, w: u32, h: u32, fps: u32, slot: Arc<FrameSlot>, stop: Arc<AtomicBool>, held: Device) {
    // Even frame pacing from the camera's own timestamps (METRR_CAMERA_PACING=0 turns it off).
    let pace = std::env::var("METRR_CAMERA_PACING").map_or(true, |v| v != "0");
    if let Err(e) = init_mf() {
        slot.set_error(Some(e));
        return;
    }
    let wait = |d: Duration| {
        let steps = (d.as_millis() / 100).max(1);
        for _ in 0..steps {
            if stop.load(Ordering::Relaxed) {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    };

    while !stop.load(Ordering::Relaxed) {
        let reader = match unsafe { open(&device, w, h, fps, &held) } {
            Ok(r) => r,
            Err(e) => {
                held.shutdown();
                slot.set_error(Some(e));
                wait(RETRY);
                continue;
            }
        };
        slot.set_error(None);

        let mut last_frame: Option<Instant> = None;
        while !stop.load(Ordering::Relaxed) {
            let mut flags = 0u32;
            let mut sample: Option<IMFSample> = None;
            let mut stamp = 0i64; // 100 ns units, the device's capture time
            let result = unsafe { reader.reader.ReadSample(STREAM, 0, None, Some(&mut flags), Some(&mut stamp), Some(&mut sample)) };
            if stop.load(Ordering::Relaxed) {
                break;
            }
            if result.is_err() || flags & (MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 | MF_SOURCE_READERF_ERROR.0 as u32) != 0 {
                // Say why, with Windows' code, so a stuck device can be told apart from a busy one.
                let code = result.as_ref().err().map(|e| e.code().0 as u32);
                let why = match code {
                    // MF_E_HW_MFT_FAILED_START_STREAMING / MF_E_VIDEO_RECORDING_DEVICE_PREEMPTED
                    Some(0xC00D_3704) | Some(0xC00D_3EA3) => "another app (like Elgato Studio) is using it".to_string(),
                    // MF_E_VIDEO_RECORDING_DEVICE_INVALIDATED
                    Some(0xC00D_3EA2) => "it was unplugged or disabled".to_string(),
                    Some(c) => format!("Windows error {c:#010X}"),
                    None if flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0 => "the device ended the stream".to_string(),
                    None => format!("the device reported an error (flags {flags:#x})"),
                };
                slot.set_error(Some(format!("The camera stopped sending video: {why}. Metrr keeps trying.")));
                break;
            }
            if let Some(sample) = sample {
                // Keep to the frame rate asked for when the camera runs faster.
                let now = Instant::now();
                if last_frame.is_some_and(|t| now.duration_since(t) < reader.min_interval) {
                    continue;
                }
                last_frame = Some(now);
                if slot.is_active() {
                    // Paced by the camera's own clock (off: as they arrive).
                    let ts = (pace && stamp > 0).then(|| stamp as f64 / 10_000_000.0);
                    if let Err(e) = unsafe { copy_sample(&reader, &sample, &slot, ts) } {
                        slot.set_error(Some(format!("Camera frame error: {e}")));
                    }
                }
            }
        }
        drop(reader);
        // Give the device back to Windows (and other apps) while we wait to retry.
        held.shutdown();
        wait(RETRY);
    }
    held.shutdown();
}

/// A running camera. Dropping it stops the camera (and turns its light off).
pub struct Camera {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
    held: Device,
}

impl Drop for Camera {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        // Wakes a ReadSample stuck waiting for a frame, and frees the device for other apps.
        self.held.shutdown();
        if let Some(t) = self.thread.take() {
            // Never let a stuck driver freeze Metrr (or keep it from quitting): wait a moment,
            // then let the thread finish on its own.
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
    let held = Device::default();
    let (d, s, h) = (device.to_string(), stop.clone(), held.clone());
    let thread = std::thread::Builder::new()
        .name("camera".into())
        .spawn(move || camera_thread(d, width, height, fps, slot, s, h))
        .map_err(|e| format!("Couldn't start the camera thread: {e}"))?;
    Ok(Camera { stop, thread: Some(thread), held })
}
