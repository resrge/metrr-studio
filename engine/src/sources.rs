//! Sources: things that produce pixels for the compositor.
//!
//! - Display / Window / Game / Camera: a platform capture thread writes the newest frame into a
//!   `FrameSlot`; the render thread uploads it.
//! - Media (and animated GIFs): an FFmpeg player thread, same `FrameSlot` mechanism, plus an
//!   audio feed for the mixer.
//! - Image: decoded once; with several images it's a slideshow (loaded in the background).
//! - Text: rendered on the CPU when its settings or its file change.
//! - Color: a solid colour at a given size.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use crate::audio::{new_feed, FeedBuffer};
use crate::compositor::{Compositor, PixelFormat, SourceTexture};
use crate::media::{MediaOptions, MediaPlayer};
use crate::platform;
use crate::scene::{parse_color, SourceDesc};

/// The newest frame from a producer thread. The render thread uploads it when `version` changes.
pub struct FrameSlot {
    inner: Mutex<SlotInner>,
    /// False while no visible item in the live scene uses this source: producers skip the
    /// (expensive) CPU copy of frames nobody will see, and media pauses.
    active: AtomicBool,
    /// A problem the producer ran into after starting (device unplugged, display gone, …).
    error: Mutex<Option<String>>,
}

struct SlotInner {
    version: u64,
    width: u32,
    height: u32,
    format: PixelFormat,
    data: Vec<u8>,
    /// Timed frames (cameras) waiting for their moment; see `Pacing`.
    queue: VecDeque<Queued>,
    spare: Vec<Vec<u8>>,
    pacing: Pacing,
}

struct Queued {
    width: u32,
    height: u32,
    format: PixelFormat,
    data: Vec<u8>,
    due: Instant,
}

/// Frame pacing for devices that stamp their frames (cameras, capture cards).
///
/// USB devices deliver frames in uneven bursts: two close together, then a gap. Shown as they
/// arrive, a 60 fps feed stutters (one frame held twice, the next one skipped). Each frame instead
/// carries the device's own capture time, which is evenly spaced; we map that clock onto ours
/// (the smallest arrival delay seen, slowly tracking drift) and show each frame at its capture
/// time plus a small margin that covers the arrival jitter. Frames then come out as evenly as
/// the device took them, a few milliseconds later.
#[derive(Default)]
struct Pacing {
    anchor: Option<Instant>,
    /// Arrival minus capture time, at its smallest (seconds).
    offset: f64,
    /// How late frames arrive beyond that, at worst lately (seconds).
    jitter: f64,
    last_ts: f64,
}

/// Largest and smallest extra delay pacing adds.
const PACE_MIN: f64 = 0.004;
const PACE_MAX: f64 = 0.045;
const PACE_QUEUE: usize = 6;

impl Pacing {
    /// When a frame captured at `ts` (device seconds) arriving `now` should be shown.
    fn due(&mut self, ts: f64, now: Instant) -> Instant {
        let anchor = *self.anchor.get_or_insert(now);
        let arrived = now.duration_since(anchor).as_secs_f64();
        let delay = arrived - ts;
        // First frame, the device's clock jumped (restart, seek), or stamps stopped moving.
        if self.last_ts == 0.0 || ts <= self.last_ts || (delay - self.offset).abs() > 0.5 {
            self.offset = delay;
            self.jitter = 0.008;
        } else {
            // Drift: let the offset creep up very slowly; a faster frame pulls it straight down.
            self.offset = delay.min(self.offset + 0.000_02);
            // The worst recent lateness, fading slowly, so the margin (and the pace) stays steady.
            self.jitter = (delay - self.offset).max(self.jitter * 0.998);
        }
        self.last_ts = ts;
        let margin = (self.jitter * 1.25 + 0.003).clamp(PACE_MIN, PACE_MAX);
        let at = ts + self.offset + margin;
        anchor + Duration::from_secs_f64(at.max(arrived).min(arrived + PACE_MAX))
    }
}

impl SlotInner {
    /// Make the newest timed frame that's due the current one (older due ones are skipped).
    fn release_due(&mut self, now: Instant) {
        let Some(last) = self.queue.iter().rposition(|q| q.due <= now) else { return };
        for _ in 0..last {
            if let Some(old) = self.queue.pop_front() {
                self.spare.push(old.data);
            }
        }
        let Some(q) = self.queue.pop_front() else { return };
        let old = std::mem::replace(&mut self.data, q.data);
        if self.spare.len() < PACE_QUEUE + 2 {
            self.spare.push(old);
        }
        self.width = q.width;
        self.height = q.height;
        self.format = q.format;
        self.version = self.version.wrapping_add(1);
    }
}

impl FrameSlot {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(SlotInner {
                version: 0,
                width: 0,
                height: 0,
                format: PixelFormat::Bgra8,
                data: Vec::new(),
                queue: VecDeque::new(),
                spare: Vec::new(),
                pacing: Pacing::default(),
            }),
            active: AtomicBool::new(true),
            error: Mutex::new(None),
        })
    }

    pub fn is_active(&self) -> bool {
        self.active.load(Ordering::Relaxed)
    }

    pub fn set_error(&self, error: Option<String>) {
        *self.error.lock().unwrap_or_else(|p| p.into_inner()) = error;
    }

    fn error(&self) -> Option<String> {
        self.error.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    /// Producer side: replace the frame. `fill` writes width * height * 4 bytes (RGBA/BGRA), or
    /// width * height * 3/2 for NV12.
    pub fn write(&self, width: u32, height: u32, format: PixelFormat, fill: impl FnOnce(&mut Vec<u8>)) {
        self.write_at(width, height, format, None, fill);
    }

    /// Like `write`, for a frame the device stamped with its capture time (seconds, any start):
    /// it's shown at an even pace (see `Pacing`) instead of the moment it arrived.
    pub fn write_at(&self, width: u32, height: u32, format: PixelFormat, captured: Option<f64>, fill: impl FnOnce(&mut Vec<u8>)) {
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(ts) = captured {
            let due = inner.pacing.due(ts, Instant::now());
            let mut data = inner.spare.pop().unwrap_or_default();
            data.clear();
            fill(&mut data);
            if inner.queue.len() >= PACE_QUEUE {
                if let Some(old) = inner.queue.pop_front() {
                    inner.spare.push(old.data);
                }
            }
            inner.queue.push_back(Queued { width, height, format, data, due });
            return;
        }
        inner.queue.clear();
        inner.data.clear();
        fill(&mut inner.data);
        inner.width = width;
        inner.height = height;
        inner.format = format;
        inner.version = inner.version.wrapping_add(1);
    }

    /// Consumer side: if there is a newer frame than `seen`, call `use_frame` with it.
    fn take_if_newer(&self, seen: u64, use_frame: impl FnOnce(u32, u32, PixelFormat, &[u8])) -> Option<u64> {
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        inner.release_due(Instant::now());
        if inner.version == seen || inner.width == 0 {
            return None;
        }
        use_frame(inner.width, inner.height, inner.format, &inner.data);
        Some(inner.version)
    }
}

/// Images for a slideshow, filled in by a loader thread.
type SlideImages = Arc<Mutex<Vec<Option<image::RgbaImage>>>>;

enum Kind {
    /// Display / window / game / camera capture. Dropping `_capture` stops it.
    Live { slot: Arc<FrameSlot>, _capture: Option<Box<dyn Send>>, seen: u64 },
    Media { slot: Arc<FrameSlot>, player: MediaPlayer, seen: u64, feed: Option<FeedBuffer> },
    Image { pending: Option<image::RgbaImage> },
    Slideshow { images: SlideImages, order: Vec<usize>, pos: usize, shown: Option<usize>, last_switch: Instant, interval: Duration },
    Text { file_stamp: Option<SystemTime>, last_check: Instant, dirty: bool, captions_ver: u64 },
    Color { rgba: [u8; 4], uploaded: bool },
}

pub struct Source {
    pub desc: SourceDesc,
    kind: Kind,
    pub texture: Option<SourceTexture>,
    /// Natural size in pixels (what the UI's transform applies to).
    pub width: u32,
    pub height: u32,
    start_error: Option<String>,
}

fn is_gif(path: &str) -> bool {
    path.to_lowercase().ends_with(".gif")
}

/// Scale `img` to fit inside `w`×`h`, centred on a transparent background.
fn letterbox(img: image::RgbaImage, w: u32, h: u32) -> image::RgbaImage {
    let (iw, ih) = img.dimensions();
    if (iw, ih) == (w, h) {
        return img;
    }
    let k = (f64::from(w) / f64::from(iw)).min(f64::from(h) / f64::from(ih));
    let (sw, sh) = (((f64::from(iw) * k).round() as u32).clamp(1, w), ((f64::from(ih) * k).round() as u32).clamp(1, h));
    let scaled = image::imageops::resize(&img, sw, sh, image::imageops::FilterType::Triangle);
    let mut out = image::RgbaImage::new(w, h);
    image::imageops::overlay(&mut out, &scaled, i64::from((w - sw) / 2), i64::from((h - sh) / 2));
    out
}

/// Cheap pseudo-random order for shuffled slideshows (no extra crate).
fn shuffled(n: usize) -> Vec<usize> {
    let mut v: Vec<usize> = (0..n).collect();
    let mut seed = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map_or(1, |d| d.as_nanos() as u64) | 1;
    for i in (1..n).rev() {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        v.swap(i, (seed % (i as u64 + 1)) as usize);
    }
    v
}

impl Source {
    pub fn new(desc: SourceDesc) -> Self {
        let mut start_error = None;
        let mut live = |started: Result<Box<dyn Send>, String>, slot: Arc<FrameSlot>| {
            let capture = match started {
                Ok(c) => Some(c),
                Err(e) => {
                    start_error = Some(e);
                    None
                }
            };
            Kind::Live { slot, _capture: capture, seen: 0 }
        };
        let media = |paths: Vec<String>, looping: bool, restart_on_show: bool, with_audio: bool| {
            let slot = FrameSlot::new();
            let feed = with_audio.then(new_feed);
            let player = MediaPlayer::start(MediaOptions { paths, looping, restart_on_show, audio: feed.clone() }, slot.clone());
            Kind::Media { slot, player, seen: 0, feed }
        };

        let (kind, width, height) = match &desc {
            SourceDesc::Display { display_index } => {
                let slot = FrameSlot::new();
                let started = platform::start_display_capture(*display_index, slot.clone()).map(|c| Box::new(c) as Box<dyn Send>);
                (live(started, slot), 0, 0)
            }
            SourceDesc::Window { title, process, cursor } => {
                let slot = FrameSlot::new();
                let started = platform::start_window_capture(title, process, *cursor, slot.clone()).map(|c| Box::new(c) as Box<dyn Send>);
                (live(started, slot), 0, 0)
            }
            SourceDesc::Game { mode, title, process, cursor } => {
                let slot = FrameSlot::new();
                let started = platform::start_game_capture(mode != "window", title, process, *cursor, slot.clone())
                    .map(|c| Box::new(c) as Box<dyn Send>);
                (live(started, slot), 0, 0)
            }
            SourceDesc::Browser { id, width, height, .. } => {
                let slot = FrameSlot::new();
                let reg = crate::browser::register(id, slot.clone());
                (live(Ok(Box::new(reg) as Box<dyn Send>), slot), *width, *height)
            }
            SourceDesc::Camera { device, width, height, fps, .. } => {
                let slot = FrameSlot::new();
                let started = platform::start_camera(device, *width, *height, *fps, slot.clone()).map(|c| Box::new(c) as Box<dyn Send>);
                (live(started, slot), 0, 0)
            }
            SourceDesc::Media { paths, looping, restart_on_show } => (media(paths.clone(), *looping, *restart_on_show, true), 0, 0),
            SourceDesc::Image { path, paths, .. } if paths.is_empty() && is_gif(path) => {
                (media(vec![path.clone()], true, false, false), 0, 0)
            }
            SourceDesc::Image { path, paths, interval, shuffle } if !paths.is_empty() => {
                let all: Vec<String> = std::iter::once(path.clone()).chain(paths.iter().cloned()).filter(|p| !p.is_empty()).collect();
                let images: SlideImages = Arc::new(Mutex::new(vec![None; all.len()]));
                let target = images.clone();
                std::thread::spawn(move || {
                    // Every slide is fitted into the first image's frame (transparent bars), so the
                    // source keeps one size and its box on the canvas never jumps.
                    let mut frame: Option<(u32, u32)> = None;
                    for (i, p) in all.iter().enumerate() {
                        let Ok(img) = image::open(p) else { continue };
                        let img = img.to_rgba8();
                        let (fw, fh) = *frame.get_or_insert(img.dimensions());
                        let img = letterbox(img, fw, fh);
                        if let Some(slot) = target.lock().unwrap_or_else(|e| e.into_inner()).get_mut(i) {
                            *slot = Some(img);
                        }
                    }
                });
                let n = images.lock().map(|v| v.len()).unwrap_or(0);
                let order = if *shuffle { shuffled(n) } else { (0..n).collect() };
                let interval = Duration::from_secs_f32(interval.clamp(0.5, 3600.0));
                (Kind::Slideshow { images, order, pos: 0, shown: None, last_switch: Instant::now(), interval }, 0, 0)
            }
            SourceDesc::Image { path, .. } => match image::open(path) {
                Ok(img) => {
                    let rgba = img.to_rgba8();
                    let (w, h) = rgba.dimensions();
                    (Kind::Image { pending: Some(rgba) }, w, h)
                }
                Err(e) => {
                    start_error = Some(format!("Couldn't open image: {e}"));
                    (Kind::Image { pending: None }, 0, 0)
                }
            },
            SourceDesc::Text { .. } => (Kind::Text { file_stamp: None, last_check: Instant::now(), dirty: true, captions_ver: u64::MAX }, 0, 0),
            SourceDesc::Color { color, width, height } => {
                let rgba = parse_color(color).unwrap_or_else(|| {
                    start_error = Some(format!("Invalid colour \"{color}\""));
                    [255, 0, 255, 255]
                });
                (Kind::Color { rgba, uploaded: false }, (*width).max(1), (*height).max(1))
            }
        };
        Self { desc, kind, texture: None, width, height, start_error }
    }

    /// Captures never carry meaningful alpha; media, images and text can.
    pub fn opaque(&self) -> bool {
        // Captures carry no meaningful alpha; web pages do (transparent overlays).
        matches!(self.kind, Kind::Live { .. }) && !matches!(self.desc, SourceDesc::Browser { .. })
    }

    pub fn error(&self) -> Option<String> {
        if let Some(e) = &self.start_error {
            return Some(e.clone());
        }
        match &self.kind {
            Kind::Live { slot, .. } | Kind::Media { slot, .. } => slot.error(),
            _ => None,
        }
    }

    /// Tell a live capture or media player whether anyone can see it right now.
    pub fn set_active(&self, active: bool) {
        if let Kind::Live { slot, .. } | Kind::Media { slot, .. } = &self.kind {
            slot.active.store(active, Ordering::Relaxed);
        }
    }

    /// The media player's audio, for the mixer.
    pub fn feed(&self) -> Option<FeedBuffer> {
        match &self.kind {
            Kind::Media { feed, .. } => feed.clone(),
            _ => None,
        }
    }

    pub fn player(&self) -> Option<&MediaPlayer> {
        match &self.kind {
            Kind::Media { player, .. } => Some(player),
            _ => None,
        }
    }

    /// Move any new pixels to the GPU.
    pub fn update(&mut self, compositor: &Compositor) {
        let desc = &self.desc;
        match &mut self.kind {
            Kind::Live { slot, seen, .. } | Kind::Media { slot, seen, .. } => {
                let mut texture = self.texture.take();
                let mut size = None;
                if let Some(v) = slot.take_if_newer(*seen, |w, h, format, data| {
                    let t = compositor.ensure_texture(texture.take(), w, h, format);
                    compositor.upload(&t, data);
                    texture = Some(t);
                    size = Some((w, h));
                }) {
                    *seen = v;
                }
                if let Some((w, h)) = size {
                    self.width = w;
                    self.height = h;
                }
                self.texture = texture;
            }
            Kind::Image { pending } => {
                if let Some(img) = pending.take() {
                    let (w, h) = img.dimensions();
                    let t = compositor.ensure_texture(self.texture.take(), w, h, PixelFormat::Rgba8);
                    compositor.upload(&t, img.as_raw());
                    self.texture = Some(t);
                }
            }
            Kind::Slideshow { images, order, pos, shown, last_switch, interval } => {
                if order.is_empty() {
                    return;
                }
                if shown.is_some() && last_switch.elapsed() >= *interval {
                    *pos = (*pos + 1) % order.len();
                    *last_switch = Instant::now();
                }
                let want = order[*pos];
                if *shown != Some(want) {
                    let imgs = images.lock().unwrap_or_else(|p| p.into_inner());
                    if let Some(Some(img)) = imgs.get(want) {
                        let (w, h) = img.dimensions();
                        let t = compositor.ensure_texture(self.texture.take(), w, h, PixelFormat::Rgba8);
                        compositor.upload(&t, img.as_raw());
                        self.texture = Some(t);
                        self.width = w;
                        self.height = h;
                        *shown = Some(want);
                        *last_switch = Instant::now();
                    }
                }
            }
            Kind::Text { file_stamp, last_check, dirty, captions_ver } => {
                let SourceDesc::Text { text, file, font, size, bold, italic, color, gradient, outline, outline_color, shadow, shadow_color, align, wrap, captions, lines } = desc
                else {
                    return;
                };
                // Text from a file: check for changes once a second.
                let mut content = text.clone();
                if *captions {
                    // Live captions: re-drawn whenever they change.
                    let (ver, now) = crate::captions::text(if *lines == 0 { 2 } else { *lines as usize });
                    if ver != *captions_ver {
                        *captions_ver = ver;
                        *dirty = true;
                    }
                    if !*dirty {
                        return;
                    }
                    // Nothing said yet: a space keeps the box (and its place) there.
                    content = if now.is_empty() { " ".into() } else { now };
                } else if !file.is_empty() {
                    if last_check.elapsed() >= Duration::from_secs(1) || *dirty {
                        *last_check = Instant::now();
                        let stamp = std::fs::metadata(file).and_then(|m| m.modified()).ok();
                        if stamp != *file_stamp {
                            *file_stamp = stamp;
                            *dirty = true;
                        }
                    }
                    if !*dirty {
                        return;
                    }
                    content = std::fs::read_to_string(file).unwrap_or_default().trim_end().to_string();
                }
                if !*dirty {
                    return;
                }
                *dirty = false;
                let parse = |c: &str, d: [u8; 4]| parse_color(c).unwrap_or(d);
                let (w, h, px) = crate::text::render(&crate::text::TextStyle {
                    text: &content,
                    font,
                    size: *size,
                    bold: *bold,
                    italic: *italic,
                    color: parse(color, [255; 4]),
                    gradient: if gradient.is_empty() { None } else { parse_color(gradient) },
                    outline: *outline,
                    outline_color: parse(outline_color, [0, 0, 0, 255]),
                    shadow: *shadow,
                    shadow_color: parse(shadow_color, [0, 0, 0, 255]),
                    align,
                    wrap: *wrap,
                });
                let t = compositor.ensure_texture(self.texture.take(), w, h, PixelFormat::Rgba8);
                compositor.upload(&t, &px);
                self.texture = Some(t);
                self.width = w;
                self.height = h;
            }
            Kind::Color { rgba, uploaded } => {
                if !*uploaded {
                    let t = compositor.ensure_texture(self.texture.take(), 1, 1, PixelFormat::Rgba8);
                    compositor.upload(&t, rgba);
                    self.texture = Some(t);
                    *uploaded = true;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn letterbox_keeps_frame_size() {
        let tall = image::RgbaImage::from_pixel(50, 200, image::Rgba([255, 0, 0, 255]));
        let out = super::letterbox(tall, 400, 200);
        assert_eq!(out.dimensions(), (400, 200));
        assert_eq!(out.get_pixel(0, 100)[3], 0, "side bars are transparent");
        assert_eq!(out.get_pixel(200, 100)[0], 255, "image is centred");
    }
}

#[cfg(test)]
mod pacing_tests {
    use super::*;

    /// Frames taken every 1/60 s but delivered in bursts come out evenly spaced.
    #[test]
    fn bursty_arrivals_come_out_even() {
        let mut p = Pacing::default();
        let start = Instant::now();
        let period = 1.0 / 60.0;
        let mut dues = Vec::new();
        for i in 0..240u32 {
            let ts = 100.0 + f64::from(i) * period;
            // Arrivals: pairs, every other frame 9 ms late, plus 5 ms of USB latency.
            let late = if i % 2 == 1 { 0.009 } else { 0.0 };
            let arrive = start + Duration::from_secs_f64(f64::from(i) * period + 0.005 + late);
            dues.push(p.due(ts, arrive));
        }
        // After settling, the gaps between due times are all one frame (± 0.5 ms).
        for w in dues[60..].windows(2) {
            let gap = w[1].duration_since(w[0]).as_secs_f64();
            assert!((gap - period).abs() < 0.0005, "uneven gap {gap}");
        }
        // And the added delay stays small.
        let last_arrive = start + Duration::from_secs_f64(239.0 * period + 0.005 + 0.009);
        let extra = dues[239].saturating_duration_since(last_arrive).as_secs_f64();
        assert!(extra < 0.03, "added {extra}s");
    }

    /// A device whose stamps don't move is shown as frames arrive.
    #[test]
    fn frozen_stamps_fall_back_to_arrival() {
        let mut p = Pacing::default();
        let start = Instant::now();
        for i in 0..10u32 {
            let arrive = start + Duration::from_millis(u64::from(i) * 16);
            let due = p.due(5.0, arrive);
            assert!(due.duration_since(arrive) <= Duration::from_secs_f64(PACE_MAX));
        }
    }

    #[test]
    fn slot_releases_frames_by_due_time() {
        let slot = FrameSlot::new();
        for i in 0..3u8 {
            slot.write_at(1, 1, PixelFormat::Rgba8, Some(f64::from(i) / 60.0), |d| d.extend_from_slice(&[i; 4]));
        }
        // Nothing is due yet right away (the margin), then the newest due one shows.
        std::thread::sleep(Duration::from_millis(80));
        let mut got = None;
        slot.take_if_newer(0, |_, _, _, data| got = Some(data[0]));
        assert_eq!(got, Some(2));
    }
}
