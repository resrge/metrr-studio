//! Per-application audio capture (Windows 10 2004+): WASAPI process loopback.
//!
//! The user picks an app by its executable name ("Spotify.exe"). A worker thread finds a running
//! process with that name, activates a process-loopback audio client for it and its child
//! processes (browsers play sound from a child process), and appends 48 kHz stereo f32 samples to
//! the mixer's buffer. When the app closes, the thread waits for it to start again and carries on,
//! so the source survives restarts.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use windows::core::{implement, Interface, Ref, HSTRING, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0};
use windows::Win32::Media::Audio::{
    ActivateAudioInterfaceAsync, eConsole, eRender, IActivateAudioInterfaceAsyncOperation, IActivateAudioInterfaceCompletionHandler,
    IActivateAudioInterfaceCompletionHandler_Impl, IAudioCaptureClient, IAudioClient, IAudioSessionControl2, IAudioSessionManager2,
    IMMDeviceEnumerator, MMDeviceEnumerator, AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM,
    AUDCLNT_STREAMFLAGS_EVENTCALLBACK, AUDCLNT_STREAMFLAGS_LOOPBACK, AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
    AUDIOCLIENT_ACTIVATION_PARAMS, AUDIOCLIENT_ACTIVATION_PARAMS_0, AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
    AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS, PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE, VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
    WAVEFORMATEX,
};
use windows::Win32::Media::Audio::WAVE_FORMAT_PCM;
use windows::Win32::System::Com::StructuredStorage::{PROPVARIANT, PROPVARIANT_0, PROPVARIANT_0_0, PROPVARIANT_0_0_0};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, BLOB, CLSCTX_ALL, COINIT_MULTITHREADED};
use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
use windows::Win32::System::Threading::{
    CreateEventW, GetExitCodeProcess, OpenProcess, QueryFullProcessImageNameW, WaitForSingleObject, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::System::Variant::VT_BLOB;

use crate::audio::{Resampler, SAMPLE_RATE};
use crate::AudioAppInfo;

/// STILL_ACTIVE from GetExitCodeProcess.
const STILL_ACTIVE: u32 = 259;
/// The mixer pulls every 10 ms; never let an unread buffer grow past 2 s.
const MAX_BUFFERED: usize = SAMPLE_RATE as usize * 2 * 2;

type Buffer = Arc<Mutex<VecDeque<f32>>>;
type Error = Arc<Mutex<Option<String>>>;

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

// ---------------------------------------------------------------------------------------------
// Listing apps
// ---------------------------------------------------------------------------------------------

/// Every running process as (pid, executable name).
fn processes() -> Vec<(u32, String)> {
    let mut out = Vec::new();
    unsafe {
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return out };
        let mut entry = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        if Process32FirstW(snap, &mut entry).is_ok() {
            loop {
                let len = entry.szExeFile.iter().position(|&c| c == 0).unwrap_or(entry.szExeFile.len());
                out.push((entry.th32ProcessID, String::from_utf16_lossy(&entry.szExeFile[..len])));
                if Process32NextW(snap, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snap);
    }
    out
}

fn exe_name_of(pid: u32) -> Option<String> {
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len).is_ok();
        let _ = CloseHandle(handle);
        if !ok {
            return None;
        }
        let path = String::from_utf16_lossy(&buf[..len as usize]);
        path.rsplit(['\\', '/']).next().map(str::to_string)
    }
}

fn alive(pid: u32) -> bool {
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { return false };
        let mut code = 0u32;
        let ok = GetExitCodeProcess(handle, &mut code).is_ok();
        let _ = CloseHandle(handle);
        ok && code == STILL_ACTIVE
    }
}

/// Processes that currently have an audio session on the default playback device.
/// (Callers' threads are already COM-initialised.)
fn audio_session_pids() -> Vec<u32> {
    let mut pids = Vec::new();
    unsafe {
        let Ok(enumerator) = CoCreateInstance::<_, IMMDeviceEnumerator>(&MMDeviceEnumerator, None, CLSCTX_ALL) else { return pids };
        let Ok(device) = enumerator.GetDefaultAudioEndpoint(eRender, eConsole) else { return pids };
        let Ok(manager) = device.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) else { return pids };
        let Ok(sessions) = manager.GetSessionEnumerator() else { return pids };
        let count = sessions.GetCount().unwrap_or(0);
        for i in 0..count {
            let Ok(control) = sessions.GetSession(i) else { continue };
            let Ok(control2) = control.cast::<IAudioSessionControl2>() else { continue };
            if let Ok(pid) = control2.GetProcessId() {
                if pid != 0 && !pids.contains(&pid) {
                    pids.push(pid);
                }
            }
        }
    }
    pids
}

fn is_own_process(name: &str) -> bool {
    let n = name.to_lowercase();
    n.contains("metrr") || n == "electron.exe"
}

/// Apps worth offering: anything with an audio session (playing or recently played), then
/// anything with a window, each once by executable name.
///
/// Runs on a thread of its own: COM must not be initialised on the caller's thread (it's
/// Electron's main thread), and nothing here may take the app down if it fails.
pub fn list_audio_apps() -> Vec<AudioAppInfo> {
    std::thread::Builder::new()
        .name("audio-apps".into())
        .spawn(|| {
            std::panic::catch_unwind(|| {
                unsafe {
                    let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
                }
                let list = collect_audio_apps();
                unsafe { windows::Win32::System::Com::CoUninitialize() };
                list
            })
            .unwrap_or_default()
        })
        .ok()
        .and_then(|t| t.join().ok())
        .unwrap_or_default()
}

fn collect_audio_apps() -> Vec<AudioAppInfo> {
    let mut out: Vec<AudioAppInfo> = Vec::new();
    for pid in audio_session_pids() {
        let Some(process) = exe_name_of(pid) else { continue };
        if is_own_process(&process) || out.iter().any(|a| a.process.eq_ignore_ascii_case(&process)) {
            continue;
        }
        out.push(AudioAppInfo { title: String::new(), process, has_audio: true });
    }
    for w in super::windows::list_windows().unwrap_or_default() {
        if let Some(a) = out.iter_mut().find(|a| a.process.eq_ignore_ascii_case(&w.process)) {
            if a.title.is_empty() {
                a.title = w.title.clone();
            }
        } else if !is_own_process(&w.process) {
            out.push(AudioAppInfo { title: w.title.clone(), process: w.process.clone(), has_audio: false });
        }
    }
    out
}

/// The process to capture for `exe`: one with an audio session if any, else the first match.
fn find_process(exe: &str) -> Option<u32> {
    let matches: Vec<u32> = processes().into_iter().filter(|(_, n)| n.eq_ignore_ascii_case(exe)).map(|(p, _)| p).collect();
    let sessions = audio_session_pids();
    matches.iter().copied().find(|p| sessions.contains(p)).or_else(|| matches.first().copied())
}

// ---------------------------------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------------------------------

#[implement(IActivateAudioInterfaceCompletionHandler)]
struct Activated {
    done: Mutex<Option<mpsc::Sender<()>>>,
}

impl IActivateAudioInterfaceCompletionHandler_Impl for Activated_Impl {
    fn ActivateCompleted(&self, _op: Ref<IActivateAudioInterfaceAsyncOperation>) -> windows::core::Result<()> {
        if let Some(tx) = lock(&self.done).take() {
            let _ = tx.send(());
        }
        Ok(())
    }
}

fn activate_loopback(pid: u32) -> Result<IAudioClient, String> {
    // Both live on the heap: Windows reads them on its own thread while activating. If activation
    // doesn't finish in time they are leaked on purpose (a few bytes), never freed under it.
    let mut params = Box::new(AUDIOCLIENT_ACTIVATION_PARAMS {
        ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
        Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
            ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                TargetProcessId: pid,
                ProcessLoopbackMode: PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
            },
        },
    });
    // ManuallyDrop: windows-rs's PROPVARIANT runs PropVariantClear when dropped, which for a
    // VT_BLOB hands `pBlobData` to CoTaskMemFree. Our blob is Rust memory, so that free corrupted
    // the process heap (the 0xC0000374 crashes in AUDIOSES/combase). It must never be cleared.
    let prop = Box::new(std::mem::ManuallyDrop::new(PROPVARIANT {
        Anonymous: PROPVARIANT_0 {
            Anonymous: std::mem::ManuallyDrop::new(PROPVARIANT_0_0 {
                vt: VT_BLOB,
                wReserved1: 0,
                wReserved2: 0,
                wReserved3: 0,
                Anonymous: PROPVARIANT_0_0_0 {
                    blob: BLOB {
                        cbSize: std::mem::size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,
                        pBlobData: (&raw mut *params).cast(),
                    },
                },
            }),
        },
    }));
    let (tx, rx) = mpsc::channel();
    let handler: IActivateAudioInterfaceCompletionHandler = Activated { done: Mutex::new(Some(tx)) }.into();
    let op = unsafe {
        ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, &IAudioClient::IID, Some(&raw const **prop), &handler)
    }
    .map_err(|e| format!("Couldn't start app audio capture (needs Windows 10 version 2004 or newer): {e}"))?;
    if rx.recv_timeout(Duration::from_secs(5)).is_err() {
        std::mem::forget(params);
        std::mem::forget(prop);
        std::mem::forget(op);
        return Err("App audio capture didn't start in time".to_string());
    }
    drop(prop);
    drop(params);
    let mut hr = windows::core::HRESULT(0);
    let mut unknown: Option<windows::core::IUnknown> = None;
    unsafe { op.GetActivateResult(&mut hr, &mut unknown) }.map_err(|e| format!("App audio capture failed: {e}"))?;
    hr.ok().map_err(|e| format!("App audio capture failed: {e}"))?;
    unknown
        .ok_or_else(|| "App audio capture failed".to_string())?
        .cast::<IAudioClient>()
        .map_err(|e| format!("App audio capture failed: {e}"))
}

/// Capture `pid` until it exits or `stop` is set. Ok(()) when the process went away.
fn capture_process(pid: u32, buffer: &Buffer, error: &Error, stop: &AtomicBool) -> Result<(), String> {
    let client = activate_loopback(pid)?;
    // Process loopback has no mix format of its own: ask for 48 kHz 16-bit stereo PCM (the format
    // Microsoft's own sample uses) and let Windows convert to it.
    const BLOCK_ALIGN: u16 = 4; // 2 channels × 2 bytes
    let format = WAVEFORMATEX {
        wFormatTag: WAVE_FORMAT_PCM as u16,
        nChannels: 2,
        nSamplesPerSec: SAMPLE_RATE,
        nAvgBytesPerSec: SAMPLE_RATE * u32::from(BLOCK_ALIGN),
        nBlockAlign: BLOCK_ALIGN,
        wBitsPerSample: 16,
        cbSize: 0,
    };
    let flags = AUDCLNT_STREAMFLAGS_LOOPBACK
        | AUDCLNT_STREAMFLAGS_EVENTCALLBACK
        | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
        | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
    unsafe {
        client
            .Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 2_000_000, 0, &format, None)
            .map_err(|e| format!("Couldn't open app audio: {e}"))?;
    }
    let event: HANDLE = unsafe { CreateEventW(None, false, false, None) }.map_err(|e| format!("Couldn't open app audio: {e}"))?;
    let result = (|| -> Result<(), String> {
        unsafe { client.SetEventHandle(event) }.map_err(|e| format!("Couldn't open app audio: {e}"))?;
        let capture: IAudioCaptureClient = unsafe { client.GetService() }.map_err(|e| format!("Couldn't open app audio: {e}"))?;
        unsafe { client.Start() }.map_err(|e| format!("Couldn't start app audio: {e}"))?;
        *lock(error) = None;

        // Windows already converts to 48 kHz; the resampler is a pass-through kept for safety.
        let mut resampler = Resampler::new(SAMPLE_RATE);
        let mut frames: Vec<[f32; 2]> = Vec::new();
        let mut last_check = Instant::now();
        while !stop.load(Ordering::Relaxed) {
            let woke = unsafe { WaitForSingleObject(event, 100) } == WAIT_OBJECT_0;
            if woke {
                loop {
                    let packet = unsafe { capture.GetNextPacketSize() }.map_err(|e| format!("App audio stopped: {e}"))?;
                    if packet == 0 {
                        break;
                    }
                    let mut data: *mut u8 = std::ptr::null_mut();
                    let mut count = 0u32;
                    let mut flags = 0u32;
                    unsafe { capture.GetBuffer(&mut data, &mut count, &mut flags, None, None) }
                        .map_err(|e| format!("App audio stopped: {e}"))?;
                    frames.clear();
                    if flags & (AUDCLNT_BUFFERFLAGS_SILENT.0 as u32) != 0 || data.is_null() {
                        frames.resize(count as usize, [0.0; 2]);
                    } else {
                        // `count` frames of the format above: 2 × i16 each.
                        let samples = unsafe { std::slice::from_raw_parts(data.cast::<i16>(), count as usize * 2) };
                        frames.extend(samples.chunks_exact(2).map(|c| [f32::from(c[0]) / 32768.0, f32::from(c[1]) / 32768.0]));
                    }
                    unsafe { capture.ReleaseBuffer(count) }.map_err(|e| format!("App audio stopped: {e}"))?;
                    let mut q = lock(buffer);
                    resampler.process(&frames, &mut q);
                    if q.len() > MAX_BUFFERED {
                        let excess = q.len() - MAX_BUFFERED / 2;
                        q.drain(..excess - excess % 2);
                    }
                }
            }
            if last_check.elapsed() >= Duration::from_secs(1) {
                last_check = Instant::now();
                if !alive(pid) {
                    break;
                }
            }
        }
        unsafe {
            let _ = client.Stop();
        }
        Ok(())
    })();
    // Release the audio client before closing the event it signals.
    drop(client);
    unsafe {
        let _ = CloseHandle(event);
    }
    result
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

pub fn start_app_audio(exe: &str, buffer: Buffer, error: Error) -> Result<AppAudio, String> {
    if exe.trim().is_empty() {
        return Err("Choose an app to capture".into());
    }
    let exe = exe.to_string();
    let stop = Arc::new(AtomicBool::new(false));
    let stop2 = stop.clone();
    let thread = std::thread::Builder::new()
        .name("app-audio".into())
        .spawn(move || {
            unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            }
            let name = HSTRING::from(exe.as_str());
            while !stop2.load(Ordering::Relaxed) {
                // A fault in here must never take Metrr down: report it on the strip and retry.
                let attempt = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| match find_process(&exe) {
                    None => *lock(&error) = Some(format!("Waiting for {name} to start")),
                    Some(pid) => {
                        if let Err(e) = capture_process(pid, &buffer, &error, &stop2) {
                            *lock(&error) = Some(e);
                        }
                    }
                }));
                if attempt.is_err() {
                    *lock(&error) = Some("App audio hit a problem; retrying".into());
                }
                // Wait a moment before looking for the app again (it closed, or capture failed).
                for _ in 0..20 {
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
