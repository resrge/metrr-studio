//! The picture Metrr Studio hands the virtual camera: one NV12 frame in shared memory.
//! Shared by the camera (vcam, which reads) and the engine (which writes), so both agree.
//!
//! Layout: a 64-byte header, then one 1920x1080 NV12 frame.
//!   0  magic u32 · 4 seq u32 (odd while a frame is being written) · 8 frame number u64
//!   16 written at, Unix ms u64 · 24 width u32 · 28 height u32
//! The camera made it (it runs in Windows' camera service, which may create "Global\" names);
//! Metrr opens it to write. A reader retries when seq changed while it copied.

use std::sync::atomic::{fence, AtomicU32, AtomicU64, Ordering};

/// The camera's COM class id (also what Metrr passes to MFCreateVirtualCamera).
pub const CLSID_STR: &str = "{7B1A3C52-4E1D-4F7A-9C3E-6D2B8A0F51E4}";
pub const CLSID_U128: u128 = 0x7B1A3C52_4E1D_4F7A_9C3E_6D2B8A0F51E4;
pub const FRIENDLY_NAME: &str = "Metrr Virtual Camera";

pub const NAME_GLOBAL: &str = "Global\\MetrrVirtualCamera";
pub const NAME_LOCAL: &str = "Local\\MetrrVirtualCamera";
pub const WIDTH: u32 = 1920;
pub const HEIGHT: u32 = 1080;
pub const FPS: u32 = 30;
pub const HEADER: usize = 64;
pub const FRAME: usize = (WIDTH * HEIGHT * 3 / 2) as usize;
pub const SIZE: usize = HEADER + FRAME;
pub const MAGIC: u32 = 0x4D56_4331; // "MVC1"
/// A frame older than this means Metrr stopped sending: the camera shows its idle picture.
pub const STALE_MS: u64 = 1500;

unsafe fn seq<'a>(base: *mut u8) -> &'a AtomicU32 {
    unsafe { &*(base.add(4) as *const AtomicU32) }
}
unsafe fn frame_no<'a>(base: *mut u8) -> &'a AtomicU64 {
    unsafe { &*(base.add(8) as *const AtomicU64) }
}
unsafe fn written<'a>(base: *mut u8) -> &'a AtomicU64 {
    unsafe { &*(base.add(16) as *const AtomicU64) }
}

/// Set up a fresh block (the camera does this when it makes it).
///
/// # Safety
/// `base` points at `SIZE` writable bytes, 8-byte aligned.
pub unsafe fn init(base: *mut u8) {
    unsafe {
        std::ptr::write_bytes(base, 0, HEADER);
        (base.add(24) as *mut u32).write(WIDTH);
        (base.add(28) as *mut u32).write(HEIGHT);
        (base as *mut u32).write_volatile(MAGIC);
    }
}

/// True once the camera has made the block.
///
/// # Safety
/// `base` points at `SIZE` readable bytes.
pub unsafe fn ready(base: *mut u8) -> bool {
    unsafe { (base as *const u32).read_volatile() == MAGIC }
}

/// Write one frame (`y`: WIDTH*HEIGHT bytes, `uv`: WIDTH*HEIGHT/2).
///
/// # Safety
/// `base` points at `SIZE` writable bytes, 8-byte aligned; one writer at a time.
pub unsafe fn write(base: *mut u8, y: &[u8], uv: &[u8], number: u64, now_ms: u64) {
    let n = (WIDTH * HEIGHT) as usize;
    if y.len() < n || uv.len() < n / 2 {
        return;
    }
    unsafe {
        let s = seq(base);
        let start = s.load(Ordering::Relaxed) | 1; // odd: being written
        s.store(start, Ordering::Relaxed);
        fence(Ordering::Release);
        std::ptr::copy_nonoverlapping(y.as_ptr(), base.add(HEADER), n);
        std::ptr::copy_nonoverlapping(uv.as_ptr(), base.add(HEADER + n), n / 2);
        frame_no(base).store(number, Ordering::Relaxed);
        written(base).store(now_ms, Ordering::Relaxed);
        s.store(start.wrapping_add(1), Ordering::Release); // even: done
    }
}

/// Copy the latest frame into `dst` (FRAME bytes). Returns its (number, written-at ms), or None
/// when no frame was ever written or a whole frame couldn't be read without it changing.
///
/// # Safety
/// `base` points at `SIZE` readable bytes, 8-byte aligned.
pub unsafe fn read(base: *mut u8, dst: &mut [u8]) -> Option<(u64, u64)> {
    if dst.len() < FRAME {
        return None;
    }
    unsafe {
        let s = seq(base);
        for _ in 0..4 {
            let before = s.load(Ordering::Acquire);
            if before == 0 {
                return None; // nothing written yet
            }
            if before & 1 == 1 {
                std::thread::yield_now();
                continue;
            }
            std::ptr::copy_nonoverlapping(base.add(HEADER), dst.as_mut_ptr(), FRAME);
            let info = (frame_no(base).load(Ordering::Relaxed), written(base).load(Ordering::Relaxed));
            fence(Ordering::Acquire);
            if s.load(Ordering::Relaxed) == before {
                return Some(info);
            }
        }
        None
    }
}

/// The camera's picture while Metrr isn't sending: dark grey with a lighter band.
pub fn idle_frame(dst: &mut [u8]) {
    let (w, h) = (WIDTH as usize, HEIGHT as usize);
    for row in 0..h {
        let v = if (h * 45 / 100..h * 55 / 100).contains(&row) { 40 } else { 24 };
        dst[row * w..(row + 1) * w].fill(v);
    }
    dst[w * h..w * h * 3 / 2].fill(128);
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn block() -> Vec<u64> {
        vec![0u64; SIZE.div_ceil(8)]
    }

    #[test]
    fn frames_round_trip() {
        let mut mem = block();
        let base = mem.as_mut_ptr() as *mut u8;
        let mut out = vec![0u8; FRAME];
        unsafe {
            assert!(!ready(base));
            init(base);
            assert!(ready(base));
            assert_eq!(read(base, &mut out), None, "nothing yet");
            let n = (WIDTH * HEIGHT) as usize;
            write(base, &vec![200; n], &vec![90; n / 2], 7, 1234);
            assert_eq!(read(base, &mut out), Some((7, 1234)));
            assert_eq!(out[0], 200);
            assert_eq!(out[n], 90);
            write(base, &vec![50; n], &vec![128; n / 2], 8, 1300);
            assert_eq!(read(base, &mut out), Some((8, 1300)));
            assert_eq!(out[n - 1], 50);
            // a short frame is ignored
            write(base, &[1, 2, 3], &[], 9, 1400);
            assert_eq!(read(base, &mut out).map(|r| r.0), Some(8));
        }
    }

    #[test]
    fn a_frame_being_written_is_not_read() {
        let mut mem = block();
        let base = mem.as_mut_ptr() as *mut u8;
        let mut out = vec![0u8; FRAME];
        unsafe {
            init(base);
            seq(base).store(3, Ordering::Relaxed); // a writer is mid-frame
            assert_eq!(read(base, &mut out), None);
        }
    }

    #[test]
    fn idle_picture_is_dark() {
        let mut f = vec![0u8; FRAME];
        idle_frame(&mut f);
        assert_eq!(f[0], 24);
        assert_eq!(f[(WIDTH * HEIGHT / 2 + 10) as usize], 40);
        assert_eq!(f[FRAME - 1], 128);
    }
}
