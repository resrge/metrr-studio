//! Virtual camera (0.20, Windows 11): "Metrr Virtual Camera" in Zoom, Discord, Teams, browsers…
//!
//! The camera itself is a small DLL (vcam/, registered by the installer) that Windows runs in its
//! camera service. This output registers the camera for as long as it runs (MFCreateVirtualCamera)
//! and writes the program picture, 1920x1080 at 30 fps, into the shared memory the camera reads
//! (vcam/src/shm.rs). The camera makes that memory when an app first opens it, so until then frames
//! simply have nowhere to go.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ffmpeg_next as ff;
use ff::{format, frame};

use crate::audio::MixBlock;
use crate::output::{Nv12Frame, OutputConfig, OutputStats};

#[path = "../../vcam/src/shm.rs"]
#[allow(dead_code)]
pub mod shm;

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// Canvas frames → 1920x1080 NV12 (scaled when the canvas is another size), at 30 fps.
struct Converter {
    src: (u32, u32),
    step: u64,
    scaler: Option<(ff::software::scaling::Context, frame::Video, frame::Video)>,
    y: Vec<u8>,
    uv: Vec<u8>,
}

impl Converter {
    fn new(width: u32, height: u32, fps: u32) -> Result<Self, String> {
        let (w, h) = (shm::WIDTH, shm::HEIGHT);
        let scaler = if (width, height) != (w, h) {
            let ctx = ff::software::scaling::Context::get(format::Pixel::NV12, width, height, format::Pixel::NV12, w, h, ff::software::scaling::Flags::BILINEAR)
                .map_err(|e| format!("Couldn't scale for the virtual camera: {e}"))?;
            Some((ctx, frame::Video::new(format::Pixel::NV12, width, height), frame::Video::new(format::Pixel::NV12, w, h)))
        } else {
            None
        };
        let n = (w * h) as usize;
        Ok(Self { src: (width, height), step: u64::from((fps + shm::FPS / 2) / shm::FPS).max(1), scaler, y: vec![0; n], uv: vec![128; n / 2] })
    }

    /// The frame as the camera's Y and UV planes, or None when this one is skipped (frame rate).
    fn convert<'a>(&'a mut self, f: &'a Nv12Frame) -> Result<Option<(&'a [u8], &'a [u8])>, String> {
        if f.index % self.step != 0 {
            return Ok(None);
        }
        let (sw, sh) = (self.src.0 as usize, self.src.1 as usize);
        if f.y.len() < sw * sh || f.uv.len() < sw * sh / 2 {
            return Ok(None);
        }
        let Some((ctx, src, dst)) = self.scaler.as_mut() else {
            return Ok(Some((&f.y, &f.uv)));
        };
        for (plane, data, rows) in [(0, &f.y, sh), (1, &f.uv, sh / 2)] {
            let stride = src.stride(plane);
            let out = src.data_mut(plane);
            for r in 0..rows {
                out[r * stride..r * stride + sw].copy_from_slice(&data[r * sw..(r + 1) * sw]);
            }
        }
        ctx.run(src, dst).map_err(|e| format!("Scaling failed: {e}"))?;
        let (w, h) = (shm::WIDTH as usize, shm::HEIGHT as usize);
        for (plane, out, rows) in [(0, &mut self.y, h), (1, &mut self.uv, h / 2)] {
            let stride = dst.stride(plane);
            let data = dst.data(plane);
            for r in 0..rows {
                out[r * w..(r + 1) * w].copy_from_slice(&data[r * stride..r * stride + w]);
            }
        }
        Ok(Some((&self.y, &self.uv)))
    }
}

/// The output thread: register the camera, then hand it every (30 fps) frame until stopped.
#[allow(clippy::too_many_arguments)]
pub fn run(
    cfg: OutputConfig,
    video_rx: Receiver<Arc<Nv12Frame>>,
    audio_rx: Receiver<Arc<MixBlock>>,
    pending: Arc<AtomicUsize>,
    stop: Arc<AtomicBool>,
    stats: Arc<Mutex<OutputStats>>,
) -> Result<(), String> {
    let fail = |e: String| {
        let mut s = lock(&stats);
        s.state = "error".into();
        s.error = Some(e.clone());
        Err(e)
    };
    let camera = match platform::Camera::start() {
        Ok(c) => c,
        Err(e) => return fail(e),
    };
    let mut conv = match Converter::new(cfg.width, cfg.height, cfg.fps) {
        Ok(c) => c,
        Err(e) => return fail(e),
    };
    {
        let mut s = lock(&stats);
        s.state = "ready".into(); // registered; no app has opened it yet
        s.encoder = shm::FRIENDLY_NAME.into();
    }
    let started = Instant::now();
    let mut memory: Option<platform::Memory> = None;
    let mut next_try = Instant::now();
    let mut written = 0u64;
    let result = loop {
        match video_rx.recv_timeout(Duration::from_millis(50)) {
            Ok(frame) => {
                pending.fetch_sub(1, Ordering::Relaxed);
                if memory.is_none() && Instant::now() >= next_try {
                    memory = platform::Memory::open();
                    next_try = Instant::now() + Duration::from_millis(500);
                    lock(&stats).state = if memory.is_some() { "live" } else { "ready" }.into();
                }
                match conv.convert(&frame) {
                    Ok(Some((y, uv))) => {
                        if let Some(m) = &memory {
                            unsafe { shm::write(m.base(), y, uv, frame.index, shm::now_ms()) };
                            written += 1;
                        }
                        let mut s = lock(&stats);
                        s.frames = written;
                        s.seconds = started.elapsed().as_secs_f64();
                    }
                    Ok(None) => {}
                    Err(e) => break Err(e),
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break Ok(()),
        }
        while audio_rx.try_recv().is_ok() {} // the camera has no sound
        if stop.load(Ordering::Relaxed) {
            break Ok(());
        }
    };
    drop(memory);
    camera.stop();
    let mut s = lock(&stats);
    s.state = if result.is_ok() { "stopped" } else { "error" }.into();
    if let Err(e) = &result {
        s.error = Some(e.clone());
    }
    result
}

#[cfg(windows)]
mod platform {
    use super::shm;
    use std::ffi::c_void;
    use windows::core::{Interface, GUID, HRESULT, PCWSTR};
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::Media::MediaFoundation::{IMFVirtualCamera, MFShutdown, MFStartup, MFVirtualCameraAccess, MFVirtualCameraAccess_CurrentUser, MFVirtualCameraLifetime, MFVirtualCameraLifetime_Session, MFVirtualCameraType, MFVirtualCameraType_SoftwareCameraSource, MFSTARTUP_FULL, MF_VERSION};
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};
    use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};
    use windows::Win32::System::Memory::{MapViewOfFile, OpenFileMappingW, UnmapViewOfFile, FILE_MAP_READ, FILE_MAP_WRITE, MEMORY_MAPPED_VIEW_ADDRESS};

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    type CreateFn = unsafe extern "system" fn(MFVirtualCameraType, MFVirtualCameraLifetime, MFVirtualCameraAccess, PCWSTR, PCWSTR, *const GUID, u32, *mut *mut c_void) -> HRESULT;

    pub struct Camera {
        cam: IMFVirtualCamera,
    }

    impl Camera {
        /// Register "Metrr Virtual Camera" for this session and switch it on.
        pub fn start() -> Result<Self, String> {
            unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
                MFStartup(MF_VERSION, MFSTARTUP_FULL).map_err(|e| format!("Media Foundation didn't start: {e}"))?;
                // Looked up at run time: Windows 10 doesn't have it, and Metrr must still start there.
                let dll = wide("mfsensorgroup.dll");
                let lib = LoadLibraryW(PCWSTR(dll.as_ptr())).map_err(|_| "The virtual camera needs Windows 11.".to_string())?;
                let proc = GetProcAddress(lib, windows::core::s!("MFCreateVirtualCamera")).ok_or("The virtual camera needs Windows 11.")?;
                let create: CreateFn = std::mem::transmute(proc);
                let name = wide(shm::FRIENDLY_NAME);
                let clsid = wide(shm::CLSID_STR);
                let mut raw = std::ptr::null_mut();
                create(MFVirtualCameraType_SoftwareCameraSource, MFVirtualCameraLifetime_Session, MFVirtualCameraAccess_CurrentUser, PCWSTR(name.as_ptr()), PCWSTR(clsid.as_ptr()), std::ptr::null(), 0, &mut raw)
                    .ok()
                    .map_err(|e| format!("Couldn't add the virtual camera: {}", e.message()))?;
                let cam = IMFVirtualCamera::from_raw(raw);
                cam.Start(None).map_err(|e| {
                    let _ = cam.Shutdown();
                    // The DLL isn't registered (a build that wasn't installed): REGDB_E_CLASSNOTREG and kin.
                    format!("The virtual camera isn't installed on this PC ({}). Install Metrr Studio with its installer, or Settings → Output → Install virtual camera.", e.message())
                })?;
                Ok(Self { cam })
            }
        }

        pub fn stop(self) {
            unsafe {
                let _ = self.cam.Stop();
                let _ = self.cam.Remove();
                let _ = self.cam.Shutdown();
                drop(self.cam);
                let _ = MFShutdown();
                CoUninitialize();
            }
        }
    }

    /// The camera's shared memory, open for writing.
    pub struct Memory {
        handle: HANDLE,
        view: MEMORY_MAPPED_VIEW_ADDRESS,
    }

    impl Memory {
        pub fn open() -> Option<Self> {
            for name in [shm::NAME_GLOBAL, shm::NAME_LOCAL] {
                let n = wide(name);
                unsafe {
                    let Ok(handle) = OpenFileMappingW((FILE_MAP_READ | FILE_MAP_WRITE).0, false, PCWSTR(n.as_ptr())) else { continue };
                    let view = MapViewOfFile(handle, FILE_MAP_READ | FILE_MAP_WRITE, 0, 0, shm::SIZE);
                    if view.Value.is_null() || !shm::ready(view.Value as *mut u8) {
                        if !view.Value.is_null() {
                            let _ = UnmapViewOfFile(view);
                        }
                        let _ = CloseHandle(handle);
                        continue;
                    }
                    return Some(Self { handle, view });
                }
            }
            None
        }
        pub fn base(&self) -> *mut u8 {
            self.view.Value as *mut u8
        }
    }

    impl Drop for Memory {
        fn drop(&mut self) {
            unsafe {
                let _ = UnmapViewOfFile(self.view);
                let _ = CloseHandle(self.handle);
            }
        }
    }
}

#[cfg(not(windows))]
mod platform {
    pub struct Camera;
    impl Camera {
        pub fn start() -> Result<Self, String> {
            Err("The virtual camera is only on Windows 11 for now.".into())
        }
        pub fn stop(self) {}
    }
    pub struct Memory;
    impl Memory {
        pub fn open() -> Option<Self> {
            None
        }
        pub fn base(&self) -> *mut u8 {
            std::ptr::null_mut()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_are_scaled_and_thinned_to_30_fps() {
        crate::output::init();
        let mut c = Converter::new(1280, 720, 60).unwrap();
        let f = |i: u64| Nv12Frame { index: i, canvas: 0, y: vec![(100 + i) as u8; 1280 * 720], uv: vec![128; 1280 * 360] };
        assert!(c.convert(&f(1)).unwrap().is_none(), "every other frame at 60 fps");
        let two = f(2);
        let (y, uv) = c.convert(&two).unwrap().unwrap();
        assert_eq!(y.len(), 1920 * 1080);
        assert_eq!(uv.len(), 1920 * 540);
        assert!((y[1920 * 540 + 960] as i32 - 102).abs() <= 1);
        // Same size: passed straight through.
        let mut same = Converter::new(1920, 1080, 30).unwrap();
        let g = Nv12Frame { index: 5, canvas: 0, y: vec![7; 1920 * 1080], uv: vec![9; 1920 * 540] };
        let (y, _) = same.convert(&g).unwrap().unwrap();
        assert_eq!(y[0], 7);
    }

    #[test]
    fn not_windows_says_so() {
        #[cfg(not(windows))]
        assert!(platform::Camera::start().is_err());
    }
}
