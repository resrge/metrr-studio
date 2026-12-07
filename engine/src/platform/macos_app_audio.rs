//! Per-application audio capture on macOS (14.2 or later): Core Audio process taps.
//!
//! The user picks an app; it's stored by bundle id ("com.spotify.client"). A worker thread finds
//! every audio process belonging to that app (browsers and Electron apps play sound from helper
//! processes such as "com.google.Chrome.helper"), taps them as one stereo mix, reads the tap
//! through a private aggregate device and appends 48 kHz stereo f32 samples to the mixer's buffer.
//! When the app closes, or starts a new helper, the tap is rebuilt, so the source survives restarts.
//!
//! macOS asks for the "System Audio Recording" permission the first time.

use std::collections::VecDeque;
use std::ffi::{c_void, CStr};
use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use objc2::rc::Retained;
use objc2::AllocAnyThread;
use objc2_app_kit::{NSApplicationActivationPolicy, NSRunningApplication, NSWorkspace};
use objc2_core_audio::{
    kAudioAggregateDeviceIsPrivateKey, kAudioAggregateDeviceNameKey, kAudioAggregateDeviceTapAutoStartKey,
    kAudioAggregateDeviceTapListKey, kAudioAggregateDeviceUIDKey, kAudioHardwarePropertyProcessObjectList,
    kAudioObjectPropertyElementMain, kAudioObjectPropertyScopeGlobal, kAudioObjectSystemObject, kAudioProcessPropertyBundleID,
    kAudioProcessPropertyIsRunningOutput, kAudioProcessPropertyPID, kAudioSubTapDriftCompensationKey, kAudioSubTapUIDKey,
    kAudioTapPropertyFormat, AudioDeviceCreateIOProcID, AudioDeviceDestroyIOProcID, AudioDeviceIOProcID, AudioDeviceStart,
    AudioDeviceStop, AudioHardwareCreateAggregateDevice, AudioHardwareCreateProcessTap, AudioHardwareDestroyAggregateDevice,
    AudioHardwareDestroyProcessTap, AudioObjectGetPropertyData, AudioObjectGetPropertyDataSize, AudioObjectID,
    AudioObjectPropertyAddress, CATapDescription, CATapMuteBehavior,
};
use objc2_core_audio_types::{kAudioFormatFlagIsFloat, AudioBuffer, AudioBufferList, AudioStreamBasicDescription, AudioTimeStamp};
use objc2_core_foundation::{
    kCFAllocatorDefault, kCFTypeArrayCallBacks, kCFTypeDictionaryKeyCallBacks, kCFTypeDictionaryValueCallBacks, CFArray,
    CFDictionary, CFMutableDictionary, CFRetained, CFString,
};
use objc2_foundation::{NSArray, NSNumber, NSString};

use crate::audio::{Resampler, SAMPLE_RATE};
use crate::AudioAppInfo;

/// Most audio kept waiting for the mixer: 2 s of stereo.
const MAX_BUFFERED: usize = SAMPLE_RATE as usize * 2 * 2;

type Buffer = Arc<Mutex<VecDeque<f32>>>;
type Error = Arc<Mutex<Option<String>>>;

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

// ---------------------------------------------------------------------------------------------
// Core Audio properties
// ---------------------------------------------------------------------------------------------

fn address(selector: u32) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress { mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain }
}

/// A fixed-size property (numbers, structs).
fn get<T: Copy>(object: AudioObjectID, selector: u32) -> Option<T> {
    let addr = address(selector);
    // Plain C data (numbers, AudioStreamBasicDescription): all-zero is a valid starting value.
    let mut value: T = unsafe { std::mem::zeroed() };
    let mut size = std::mem::size_of::<T>() as u32;
    let status = unsafe {
        AudioObjectGetPropertyData(object, NonNull::from(&addr), 0, std::ptr::null(), NonNull::from(&mut size), NonNull::from(&mut value).cast())
    };
    (status == 0).then_some(value)
}

/// A string property (Core Audio hands back a retained CFString).
fn get_string(object: AudioObjectID, selector: u32) -> Option<String> {
    let addr = address(selector);
    let mut value: *const CFString = std::ptr::null();
    let mut size = std::mem::size_of::<*const CFString>() as u32;
    let status = unsafe {
        AudioObjectGetPropertyData(object, NonNull::from(&addr), 0, std::ptr::null(), NonNull::from(&mut size), NonNull::from(&mut value).cast())
    };
    let ptr = NonNull::new(value.cast_mut()).filter(|_| status == 0)?;
    let s = unsafe { CFRetained::from_raw(ptr) };
    Some(s.to_string())
}

/// Every process Core Audio knows about (anything that has opened an audio device).
fn process_objects() -> Vec<AudioObjectID> {
    let addr = address(kAudioHardwarePropertyProcessObjectList);
    let system = kAudioObjectSystemObject as AudioObjectID;
    let mut size = 0u32;
    if unsafe { AudioObjectGetPropertyDataSize(system, NonNull::from(&addr), 0, std::ptr::null(), NonNull::from(&mut size)) } != 0 {
        return Vec::new();
    }
    let mut ids = vec![0 as AudioObjectID; size as usize / std::mem::size_of::<AudioObjectID>()];
    if ids.is_empty() {
        return ids;
    }
    let status = unsafe {
        AudioObjectGetPropertyData(system, NonNull::from(&addr), 0, std::ptr::null(), NonNull::from(&mut size), NonNull::new_unchecked(ids.as_mut_ptr()).cast())
    };
    if status != 0 {
        return Vec::new();
    }
    ids.truncate(size as usize / std::mem::size_of::<AudioObjectID>());
    ids
}

struct AudioProcess {
    object: AudioObjectID,
    /// The app it belongs to (its helpers folded in).
    app: String,
    playing: bool,
}

/// "com.google.Chrome.helper.Renderer" → "com.google.Chrome". Safari plays web audio from
/// WebKit's own processes, which count as Safari.
fn app_of(bundle: &str) -> String {
    if bundle.starts_with("com.apple.WebKit") {
        return "com.apple.Safari".into();
    }
    match bundle.to_lowercase().find(".helper") {
        Some(i) if i > 0 => bundle[..i].to_string(),
        _ => bundle.to_string(),
    }
}

fn audio_processes() -> Vec<AudioProcess> {
    let me = std::process::id() as i32;
    process_objects()
        .into_iter()
        .filter_map(|object| {
            let pid: i32 = get(object, kAudioProcessPropertyPID)?;
            if pid == me {
                return None;
            }
            let bundle = get_string(object, kAudioProcessPropertyBundleID).filter(|b| !b.is_empty())?;
            let playing = get::<u32>(object, kAudioProcessPropertyIsRunningOutput).unwrap_or(0) != 0;
            Some(AudioProcess { object, app: app_of(&bundle), playing })
        })
        .collect()
}

fn is_own(bundle: &str) -> bool {
    let b = bundle.to_lowercase();
    b.contains("metrr") || b.contains("electron")
}

/// The app's name as the Dock shows it.
fn app_name(bundle: &str) -> String {
    let apps = NSRunningApplication::runningApplicationsWithBundleIdentifier(&NSString::from_str(bundle));
    apps.iter()
        .find_map(|a| a.localizedName().map(|n| n.to_string()))
        .unwrap_or_else(|| guess_name(bundle))
}

/// An app that isn't running: guess from its id ("com.spotify.client" → "Spotify").
fn guess_name(bundle: &str) -> String {
    const GENERIC: [&str; 8] = ["client", "app", "desktop", "mac", "macos", "osx", "xos", "stable"];
    let part = bundle.rsplit('.').find(|p| !GENERIC.contains(&p.to_lowercase().as_str())).unwrap_or(bundle);
    let mut c = part.chars();
    c.next().map_or_else(String::new, |f| f.to_uppercase().chain(c).collect())
}

/// Apps worth offering: anything using audio (playing first), then regular apps that are open,
/// each once. `process` is the bundle id the source stores, `title` the app's name.
pub fn list_audio_apps() -> Vec<AudioAppInfo> {
    std::panic::catch_unwind(|| {
        let mut out: Vec<AudioAppInfo> = Vec::new();
        let mut procs = audio_processes();
        procs.sort_by_key(|p| !p.playing);
        for p in procs {
            if is_own(&p.app) {
                continue;
            }
            match out.iter_mut().find(|a| a.process.eq_ignore_ascii_case(&p.app)) {
                Some(a) => a.has_audio |= p.playing,
                None => out.push(AudioAppInfo { title: app_name(&p.app), process: p.app, has_audio: p.playing }),
            }
        }
        let running = NSWorkspace::sharedWorkspace().runningApplications();
        for app in running.iter() {
            if app.activationPolicy() != NSApplicationActivationPolicy::Regular {
                continue;
            }
            let Some(bundle) = app.bundleIdentifier().map(|b| b.to_string()) else { continue };
            if is_own(&bundle) || out.iter().any(|a| a.process.eq_ignore_ascii_case(&bundle)) {
                continue;
            }
            let title = app.localizedName().map_or_else(|| bundle.clone(), |n| n.to_string());
            out.push(AudioAppInfo { title, process: bundle, has_audio: false });
        }
        out
    })
    .unwrap_or_default()
}

// ---------------------------------------------------------------------------------------------
// The tap
// ---------------------------------------------------------------------------------------------

static INSTANCE: AtomicU32 = AtomicU32::new(0);

/// What the audio callback works with. Lives in a Box whose address Core Audio holds.
struct Callback {
    buffer: Buffer,
    channels: usize,
    resampler: Mutex<Resampler>,
    frames: Mutex<Vec<[f32; 2]>>,
}

unsafe extern "C-unwind" fn io_proc(
    _device: AudioObjectID,
    _now: NonNull<AudioTimeStamp>,
    input: NonNull<AudioBufferList>,
    _input_time: NonNull<AudioTimeStamp>,
    _output: NonNull<AudioBufferList>,
    _output_time: NonNull<AudioTimeStamp>,
    client: *mut c_void,
) -> i32 {
    let Some(cb) = (unsafe { client.cast::<Callback>().as_ref() }) else { return 0 };
    let list = unsafe { input.as_ref() };
    let buffers: &[AudioBuffer] = unsafe { std::slice::from_raw_parts(list.mBuffers.as_ptr(), list.mNumberBuffers as usize) };
    let samples = |b: &AudioBuffer| -> &[f32] {
        if b.mData.is_null() {
            &[]
        } else {
            unsafe { std::slice::from_raw_parts(b.mData.cast::<f32>(), b.mDataByteSize as usize / 4) }
        }
    };
    let mut frames = lock(&cb.frames);
    frames.clear();
    match buffers {
        // One buffer per channel.
        [l, r, ..] if l.mNumberChannels == 1 => {
            frames.extend(samples(l).iter().zip(samples(r)).map(|(l, r)| [*l, *r]));
        }
        // Interleaved.
        [b, ..] => {
            let ch = (b.mNumberChannels as usize).max(1).min(cb.channels.max(1));
            frames.extend(samples(b).chunks_exact(ch).map(|f| [f[0], if ch > 1 { f[1] } else { f[0] }]));
        }
        [] => return 0,
    }
    let mut q = lock(&cb.buffer);
    lock(&cb.resampler).process(&frames, &mut q);
    if q.len() > MAX_BUFFERED {
        let excess = q.len() - MAX_BUFFERED / 2;
        q.drain(..excess - excess % 2);
    }
    0
}

fn cf(s: &CStr) -> CFRetained<CFString> {
    CFString::from_str(s.to_str().unwrap_or_default())
}

fn yes() -> Retained<NSNumber> {
    NSNumber::new_bool(true)
}

/// { tap list: [{ uid: tap, drift compensation }], name, uid, auto-start, private }.
fn aggregate_properties(tap_uid: &NSString, uid: &str, name: &str) -> CFRetained<CFDictionary> {
    unsafe {
        let sub = CFMutableDictionary::new(kCFAllocatorDefault, 2, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks)
            .expect("CFDictionary");
        let set = |d: &CFMutableDictionary, k: &CStr, v: *const c_void| CFMutableDictionary::set_value(Some(d), (&*cf(k) as *const CFString).cast(), v);
        set(&sub, kAudioSubTapUIDKey, (tap_uid as *const NSString).cast());
        set(&sub, kAudioSubTapDriftCompensationKey, (&*yes() as *const NSNumber).cast());
        let items = [CFRetained::as_ptr(&sub).as_ptr().cast_const().cast::<c_void>()];
        let taps = CFArray::new(kCFAllocatorDefault, items.as_ptr().cast_mut(), 1, &kCFTypeArrayCallBacks).expect("CFArray");

        let dict = CFMutableDictionary::new(kCFAllocatorDefault, 5, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks)
            .expect("CFDictionary");
        set(&dict, kAudioAggregateDeviceNameKey, (&*CFString::from_str(name) as *const CFString).cast());
        set(&dict, kAudioAggregateDeviceUIDKey, (&*CFString::from_str(uid) as *const CFString).cast());
        set(&dict, kAudioAggregateDeviceTapListKey, (&*taps as *const CFArray).cast());
        set(&dict, kAudioAggregateDeviceTapAutoStartKey, (&*yes() as *const NSNumber).cast());
        set(&dict, kAudioAggregateDeviceIsPrivateKey, (&*yes() as *const NSNumber).cast());
        CFRetained::cast_unchecked::<CFDictionary>(dict)
    }
}

/// A running tap of some processes. Dropping it stops and removes everything it made.
struct Tap {
    tap: AudioObjectID,
    aggregate: AudioObjectID,
    proc_id: AudioDeviceIOProcID,
    callback: *mut Callback,
}

impl Drop for Tap {
    fn drop(&mut self) {
        unsafe {
            if self.proc_id.is_some() {
                AudioDeviceStop(self.aggregate, self.proc_id);
                AudioDeviceDestroyIOProcID(self.aggregate, self.proc_id);
            }
            if self.aggregate != 0 {
                AudioHardwareDestroyAggregateDevice(self.aggregate);
            }
            if self.tap != 0 {
                AudioHardwareDestroyProcessTap(self.tap);
            }
            // Core Audio no longer calls io_proc once the IOProc is destroyed.
            if !self.callback.is_null() {
                drop(Box::from_raw(self.callback));
            }
        }
    }
}

fn status(what: &str, code: i32) -> Result<(), String> {
    if code == 0 {
        return Ok(());
    }
    // 'tccd' / permission refusals come back as a generic error; say what usually causes it.
    Err(format!(
        "Couldn't {what} (error {code}). Allow Metrr Studio in System Settings → Privacy & Security → Screen & System Audio Recording"
    ))
}

fn start_tap(objects: &[AudioObjectID], buffer: &Buffer) -> Result<Tap, String> {
    let n = INSTANCE.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let mut tap = Tap { tap: 0, aggregate: 0, proc_id: None, callback: std::ptr::null_mut() };

    let ids: Vec<Retained<NSNumber>> = objects.iter().map(|o| NSNumber::new_u32(*o)).collect();
    let list = NSArray::from_retained_slice(&ids);
    let desc = unsafe { CATapDescription::initStereoMixdownOfProcesses(CATapDescription::alloc(), &list) };
    unsafe {
        // The app is still heard as normal; we only listen in.
        desc.setMuteBehavior(CATapMuteBehavior::Unmuted);
        desc.setPrivate(true);
        desc.setName(&NSString::from_str(&format!("Metrr app audio {pid}.{n}")));
    }
    status("start app audio", unsafe { AudioHardwareCreateProcessTap(Some(&desc), &mut tap.tap) })?;

    let format: AudioStreamBasicDescription = get(tap.tap, kAudioTapPropertyFormat).ok_or("Couldn't read the app's audio format")?;
    if format.mFormatFlags & kAudioFormatFlagIsFloat == 0 || format.mBitsPerChannel != 32 {
        return Err("The app's audio came in a format Metrr can't read".into());
    }
    let rate = format.mSampleRate.round() as u32;

    let tap_uid = unsafe { desc.UUID().UUIDString() };
    let props = aggregate_properties(&tap_uid, &format!("com.resrge.metrr.appaudio.{pid}.{n}"), &format!("Metrr app audio {pid}.{n}"));
    status("start app audio", unsafe { AudioHardwareCreateAggregateDevice(&props, NonNull::from(&mut tap.aggregate)) })?;

    tap.callback = Box::into_raw(Box::new(Callback {
        buffer: buffer.clone(),
        channels: format.mChannelsPerFrame as usize,
        resampler: Mutex::new(Resampler::new(if rate > 0 { rate } else { SAMPLE_RATE })),
        frames: Mutex::new(Vec::new()),
    }));
    status("start app audio", unsafe {
        AudioDeviceCreateIOProcID(tap.aggregate, Some(io_proc), tap.callback.cast(), NonNull::from(&mut tap.proc_id))
    })?;
    status("start app audio", unsafe { AudioDeviceStart(tap.aggregate, tap.proc_id) })?;
    Ok(tap)
}

fn objects_of(bundle: &str) -> Vec<AudioObjectID> {
    let mut v: Vec<AudioObjectID> = audio_processes().into_iter().filter(|p| p.app.eq_ignore_ascii_case(bundle)).map(|p| p.object).collect();
    v.sort_unstable();
    v
}

/// A running app capture; stops its thread when dropped.
pub struct AppAudio {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Drop for AppAudio {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

pub fn start_app_audio(bundle: &str, buffer: Buffer, error: Error) -> Result<AppAudio, String> {
    if bundle.trim().is_empty() {
        return Err("Choose an app to capture".into());
    }
    let bundle = bundle.trim().to_string();
    let stop = Arc::new(AtomicBool::new(false));
    let stop2 = stop.clone();
    let thread = std::thread::Builder::new()
        .name("app-audio".into())
        .spawn(move || {
            let name = app_name(&bundle);
            while !stop2.load(Ordering::Relaxed) {
                // A fault in here must never take Metrr down: report it on the strip and retry.
                let attempt = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let objects = objects_of(&bundle);
                    if objects.is_empty() {
                        *lock(&error) = Some(format!("Waiting for {name} to play sound"));
                        return;
                    }
                    match start_tap(&objects, &buffer) {
                        Err(e) => *lock(&error) = Some(e),
                        Ok(tap) => {
                            *lock(&error) = None;
                            // Rebuild when the app's processes change (closed, or a new helper).
                            let mut last_check = Instant::now();
                            while !stop2.load(Ordering::Relaxed) {
                                std::thread::sleep(Duration::from_millis(100));
                                if last_check.elapsed() >= Duration::from_secs(1) {
                                    last_check = Instant::now();
                                    if objects_of(&bundle) != objects {
                                        break;
                                    }
                                }
                            }
                            drop(tap);
                        }
                    }
                }));
                if attempt.is_err() {
                    *lock(&error) = Some("App audio hit a problem; retrying".into());
                }
                for _ in 0..10 {
                    if stop2.load(Ordering::Relaxed) {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
        })
        .map_err(|e| format!("Couldn't start app audio: {e}"))?;
    Ok(AppAudio { stop, thread: Some(thread) })
}
