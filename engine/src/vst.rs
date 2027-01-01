//! VST3 plugins on mixer strips (0.23).
//!
//! Each plugin runs in a helper process of its own, so a plugin that crashes or hangs costs its
//! strip a moment of unprocessed sound, not the stream. The helper is Metrr's own Electron
//! program run as plain Node (`ELECTRON_RUN_AS_NODE`) with `engine/vst-helper.js`, which loads this
//! same engine library and calls `vstHostMain()`: no extra program to ship or sign. Hosting itself
//! is the `vst3-host` crate (MIT, no Steinberg SDK needed; VST3 is MIT-licensed since 3.8).
//!
//! The mixer hands each 10 ms block (480 frames, 48 kHz stereo) to the helper over its stdin and
//! waits a few milliseconds for it back; a block that doesn't come back in time goes through
//! untouched. Settings live in the plugin's own state, which Metrr saves with the scene
//! collection (base64 in the strip's filters).

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::audio::{BLOCK_FRAMES, CHANNELS};

/// One plugin on a strip, as the UI sends it (inside the strip's filters).
#[derive(Deserialize, Debug, Clone, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct VstDesc {
    /// Unique per plugin instance (stays the same across edits).
    pub id: String,
    /// The .vst3 bundle (or file).
    pub path: String,
    pub enabled: bool,
    /// Its saved state (base64), applied when it loads.
    pub state: String,
}

// --- Wire format (both sides) -----------------------------------------------------------------------
// [u32 length of the rest][u8 kind][u32 request id][payload], little endian.

const K_LOAD: u8 = 1;
const K_PROCESS: u8 = 2;
const K_GET_STATE: u8 = 3;
const K_SET_STATE: u8 = 4;
const K_EDITOR: u8 = 5;
const K_PARAMS: u8 = 6;
const K_SET_PARAM: u8 = 7;
const K_QUIT: u8 = 8;
/// Helper → engine, unasked: the plugin's settings changed (its editor), so save its state.
const K_DIRTY: u8 = 9;
const K_OK: u8 = 100;
const K_ERR: u8 = 101;

fn write_frame(w: &mut impl Write, kind: u8, id: u32, payload: &[u8]) -> std::io::Result<()> {
    let mut head = [0u8; 9];
    head[..4].copy_from_slice(&(5 + payload.len() as u32).to_le_bytes());
    head[4] = kind;
    head[5..9].copy_from_slice(&id.to_le_bytes());
    w.write_all(&head)?;
    w.write_all(payload)?;
    w.flush()
}

fn read_frame(r: &mut impl Read) -> std::io::Result<(u8, u32, Vec<u8>)> {
    let mut len = [0u8; 4];
    r.read_exact(&mut len)?;
    let len = u32::from_le_bytes(len) as usize;
    if !(5..=64 << 20).contains(&len) {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "bad frame"));
    }
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf)?;
    let id = u32::from_le_bytes([buf[1], buf[2], buf[3], buf[4]]);
    Ok((buf[0], id, buf[5..].to_vec()))
}

fn f32s_to_bytes(v: &[f32]) -> Vec<u8> {
    v.iter().flat_map(|x| x.to_le_bytes()).collect()
}

fn bytes_to_f32s(b: &[u8]) -> Vec<f32> {
    b.chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect()
}

/// What `load` tells the engine about the plugin.
#[derive(Serialize, Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct LoadedInfo {
    pub name: String,
    pub vendor: String,
    pub has_editor: bool,
    pub latency: u32,
}

/// A parameter, for Metrr's own sliders (plugins without a window of their own).
#[derive(Serialize, Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct ParamInfo {
    pub id: u32,
    pub name: String,
    pub value: f64,
    pub display: String,
    pub steps: i32,
}

// --- The helper process ------------------------------------------------------------------------------

/// The helper's whole life: read requests on stdin, answer on stdout, run the plugin's editor
/// window on this (the main) thread. Returns when told to quit or stdin closes.
pub fn host_main() -> Result<(), String> {
    // (Errors from here on go back as answers; this only fails if a thread can't start.)
    let out = Arc::new(Mutex::new(std::io::stdout()));
    let reply = {
        let out = out.clone();
        move |kind: u8, id: u32, payload: &[u8]| {
            let mut o = out.lock().unwrap_or_else(|e| e.into_inner());
            let _ = write_frame(&mut *o, kind, id, payload);
        }
    };
    // Requests: audio is answered on its own thread (never behind the editor); the rest here.
    let (ctl_tx, ctl_rx) = mpsc::channel::<(u8, u32, Vec<u8>)>();
    let (audio_tx, audio_rx) = mpsc::sync_channel::<(u32, Vec<u8>)>(4);
    std::thread::spawn(move || {
        let mut input = std::io::stdin();
        while let Ok((kind, id, payload)) = read_frame(&mut input) {
            let quit = kind == K_QUIT;
            if kind == K_PROCESS {
                let _ = audio_tx.try_send((id, payload));
            } else if ctl_tx.send((kind, id, payload)).is_err() {
                break;
            }
            if quit {
                break;
            }
        }
        let _ = ctl_tx.send((K_QUIT, 0, Vec::new()));
    });

    let mut plugin: Option<Arc<Mutex<vst3_host::Plugin>>> = None;
    let mut link: Option<vst3_host::ControlLink> = None;
    let mut window: Option<vst3_host::PluginWindow> = None;
    let mut audio_rx = Some(audio_rx);
    loop {
        match ctl_rx.recv_timeout(Duration::from_millis(15)) {
            Ok((kind, id, payload)) => match kind {
                K_QUIT => break,
                K_LOAD => {
                    let path = String::from_utf8_lossy(&payload).to_string();
                    match load(&path) {
                        Ok(p) => {
                            let info = {
                                let g = p.lock().unwrap_or_else(|e| e.into_inner());
                                LoadedInfo { name: g.info().name.clone(), vendor: g.info().vendor.clone(), has_editor: g.has_editor(), latency: g.latency_samples() }
                            };
                            link = p.lock().ok().and_then(|g| g.control_link());
                            // Audio from now on, on its own thread.
                            if let Some(rx) = audio_rx.take() {
                                let (p2, reply2) = (p.clone(), reply.clone());
                                std::thread::Builder::new().name("vst-audio".into()).spawn(move || audio_loop(p2, rx, reply2)).map_err(|e| e.to_string())?;
                            }
                            plugin = Some(p);
                            reply(K_OK, id, serde_json::to_string(&info).unwrap_or_default().as_bytes());
                        }
                        Err(e) => reply(K_ERR, id, e.as_bytes()),
                    }
                }
                K_GET_STATE | K_SET_STATE | K_PARAMS | K_SET_PARAM | K_EDITOR => {
                    let Some(p) = plugin.clone() else {
                        reply(K_ERR, id, b"No plugin loaded");
                        continue;
                    };
                    let r: Result<Vec<u8>, String> = match kind {
                        K_GET_STATE => p.lock().map_err(|e| e.to_string()).and_then(|g| g.save_state().map_err(|e| e.to_string())),
                        K_SET_STATE => p.lock().map_err(|e| e.to_string()).and_then(|mut g| g.load_state(&payload).map(|()| Vec::new()).map_err(|e| e.to_string())),
                        K_PARAMS => p.lock().map_err(|e| e.to_string()).and_then(|g| {
                            let list = g.get_parameters().map_err(|e| e.to_string())?;
                            let out: Vec<ParamInfo> = list
                                .into_iter()
                                // Only what a person would turn: no read-only meters, bypass, hidden
                                // (kIsHidden) or program-change (kIsProgramChange) parameters.
                                .filter(|q| !q.is_read_only && !q.is_bypass && q.flags & (1 << 4) == 0 && q.flags & (1 << 15) == 0)
                                .take(512)
                                .map(|q| ParamInfo { display: g.format_parameter(q.id, q.value).unwrap_or_default(), id: q.id, name: q.name, value: q.value, steps: q.step_count })
                                .collect();
                            serde_json::to_vec(&out).map_err(|e| e.to_string())
                        }),
                        K_SET_PARAM if payload.len() >= 12 => {
                            let pid = u32::from_le_bytes([payload[0], payload[1], payload[2], payload[3]]);
                            let v = f64::from_le_bytes(payload[4..12].try_into().unwrap_or([0; 8]));
                            p.lock().map_err(|e| e.to_string()).and_then(|mut g| g.set_parameter(pid, v.clamp(0.0, 1.0)).map(|()| Vec::new()).map_err(|e| e.to_string()))
                        }
                        K_EDITOR => {
                            if window.as_ref().is_some_and(|w| w.is_open()) {
                                Ok(Vec::new()) // already open (the OS brings it forward on click)
                            } else {
                                let mut w = vst3_host::PluginWindow::new(p.clone());
                                match w.open() {
                                    Ok(()) => {
                                        window = Some(w);
                                        Ok(Vec::new())
                                    }
                                    Err(e) => Err(format!("Couldn't open the plugin's window: {e}")),
                                }
                            }
                        }
                        _ => Err("Bad request".into()),
                    };
                    match r {
                        Ok(b) => reply(K_OK, id, &b),
                        Err(e) => reply(K_ERR, id, e.as_bytes()),
                    }
                }
                _ => reply(K_ERR, id, b"Unknown request"),
            },
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
        // The editor: keep its window alive, and tell the engine when settings changed.
        if let Some(w) = &window {
            let _ = w.service_platform_events();
            if w.closed_by_user() {
                window = None;
            }
        }
        if let Some(l) = &link {
            l.service();
            if l.take_dirty() {
                reply(K_DIRTY, 0, b"");
            }
        }
    }
    drop(window);
    Ok(())
}

/// Blocks in, blocks out: interleaved stereo ↔ the plugin's channels.
fn audio_loop(plugin: Arc<Mutex<vst3_host::Plugin>>, rx: Receiver<(u32, Vec<u8>)>, reply: impl Fn(u8, u32, &[u8])) {
    let mut buffers = vst3_host::AudioBuffers::new(CHANNELS, CHANNELS, BLOCK_FRAMES, f64::from(crate::audio::SAMPLE_RATE));
    while let Ok((id, payload)) = rx.recv() {
        let mut block = bytes_to_f32s(&payload);
        let frames = (block.len() / CHANNELS).min(BLOCK_FRAMES);
        for ch in 0..CHANNELS {
            for i in 0..frames {
                buffers.inputs[ch][i] = block[i * CHANNELS + ch];
            }
        }
        let ok = plugin.lock().map(|mut g| g.process_audio(&mut buffers).is_ok()).unwrap_or(false);
        if ok {
            for ch in 0..CHANNELS.min(buffers.outputs.len()) {
                for i in 0..frames {
                    block[i * CHANNELS + ch] = buffers.outputs[ch][i];
                }
            }
            // A mono plugin: its one channel on both sides.
            if buffers.outputs.len() == 1 {
                for i in 0..frames {
                    block[i * CHANNELS + 1] = block[i * CHANNELS];
                }
            }
        }
        reply(K_OK, id, &f32s_to_bytes(&block));
    }
}

fn load(path: &str) -> Result<Arc<Mutex<vst3_host::Plugin>>, String> {
    let mut host = vst3_host::Vst3Host::builder()
        .sample_rate(f64::from(crate::audio::SAMPLE_RATE))
        .block_size(BLOCK_FRAMES)
        .build()
        .map_err(|e| e.to_string())?;
    let mut plugin = host.load_plugin(path).map_err(|e| format!("Couldn't load the plugin: {e}"))?;
    plugin.start_processing().map_err(|e| format!("The plugin wouldn't start: {e}"))?;
    Ok(Arc::new(Mutex::new(plugin)))
}

// --- The engine's side ------------------------------------------------------------------------------

/// A running helper with one plugin loaded.
struct Client {
    child: Mutex<Child>,
    stdin: Mutex<ChildStdin>,
    pending: Arc<Mutex<HashMap<u32, Sender<(u8, Vec<u8>)>>>>,
    next: std::sync::atomic::AtomicU32,
    dirty: Arc<AtomicBool>,
    alive: Arc<AtomicBool>,
}

impl Client {
    fn spawn() -> Result<Self, String> {
        let exe = std::env::var_os("METRR_VST_HELPER").ok_or("VST3 plugins need Metrr's helper (METRR_VST_HELPER isn't set)")?;
        let script = std::env::var_os("METRR_VST_SCRIPT").ok_or("VST3 plugins need Metrr's helper script")?;
        let mut cmd = Command::new(exe);
        cmd.arg(script).env("ELECTRON_RUN_AS_NODE", "1").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        // (target_os, not `windows`: std's Windows-only extension is only there on a Windows build.)
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no console flashing up
        }
        let mut child = cmd.spawn().map_err(|e| format!("Couldn't start the plugin helper: {e}"))?;
        let stdin = child.stdin.take().ok_or("No pipe to the plugin helper")?;
        let mut stdout = child.stdout.take().ok_or("No pipe from the plugin helper")?;
        let pending: Arc<Mutex<HashMap<u32, Sender<(u8, Vec<u8>)>>>> = Arc::default();
        let dirty = Arc::new(AtomicBool::new(false));
        let alive = Arc::new(AtomicBool::new(true));
        {
            let (pending, dirty, alive) = (pending.clone(), dirty.clone(), alive.clone());
            std::thread::Builder::new()
                .name("vst-client".into())
                .spawn(move || {
                    while let Ok((kind, id, payload)) = read_frame(&mut stdout) {
                        if kind == K_DIRTY {
                            dirty.store(true, Ordering::Release);
                            continue;
                        }
                        if let Some(tx) = pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id) {
                            let _ = tx.send((kind, payload));
                        }
                    }
                    alive.store(false, Ordering::Release);
                    pending.lock().unwrap_or_else(|e| e.into_inner()).clear();
                })
                .map_err(|e| e.to_string())?;
        }
        Ok(Self { child: Mutex::new(child), stdin: Mutex::new(stdin), pending, next: 1.into(), dirty, alive })
    }

    fn request(&self, kind: u8, payload: &[u8], timeout: Duration) -> Result<Vec<u8>, String> {
        if !self.alive.load(Ordering::Acquire) {
            return Err("The plugin stopped".into());
        }
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel();
        self.pending.lock().unwrap_or_else(|e| e.into_inner()).insert(id, tx);
        {
            let mut w = self.stdin.lock().unwrap_or_else(|e| e.into_inner());
            if write_frame(&mut *w, kind, id, payload).is_err() {
                self.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
                return Err("The plugin stopped".into());
            }
        }
        match rx.recv_timeout(timeout) {
            Ok((K_OK, b)) => Ok(b),
            Ok((_, b)) => Err(String::from_utf8_lossy(&b).into_owned()),
            Err(_) => {
                self.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
                Err("timeout".into())
            }
        }
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        if let Ok(mut w) = self.stdin.lock() {
            let _ = write_frame(&mut *w, K_QUIT, 0, &[]);
        }
        // Give it a moment to close its window and unload, then make sure.
        if let Ok(child) = self.child.get_mut() {
            let until = Instant::now() + Duration::from_millis(1500);
            while Instant::now() < until {
                if matches!(child.try_wait(), Ok(Some(_))) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// One plugin instance on a strip: its helper (started in the background) and what it said.
pub struct Slot {
    pub id: String,
    pub path: String,
    inner: Mutex<Inner>,
}

#[derive(Default)]
struct Inner {
    client: Option<Arc<Client>>,
    info: Option<LoadedInfo>,
    error: Option<String>,
    starting: bool,
    retry_at: Option<Instant>,
    state: Vec<u8>,
    /// Blocks that didn't come back in time (shown when it keeps happening).
    late: u32,
}

impl Slot {
    /// The latency the plugin reports, while it's running (0 otherwise: it passes sound straight through).
    pub fn latency(&self) -> u32 {
        let g = self.lock();
        match (&g.client, &g.info) {
            (Some(c), Some(i)) if c.alive.load(Ordering::Acquire) => i.latency,
            _ => 0,
        }
    }

    fn new(desc: &VstDesc) -> Arc<Self> {
        let slot = Arc::new(Self { id: desc.id.clone(), path: desc.path.clone(), inner: Mutex::new(Inner { state: base64_decode(&desc.state), ..Default::default() }) });
        slot.start();
        slot
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Start (or restart) the helper and load the plugin, off the audio thread.
    fn start(self: &Arc<Self>) {
        {
            let mut g = self.lock();
            if g.starting {
                return;
            }
            g.starting = true;
        }
        let me = Arc::downgrade(self);
        let path = self.path.clone();
        std::thread::spawn(move || {
            let result = (|| -> Result<(Client, LoadedInfo), String> {
                let c = Client::spawn()?;
                let info = c.request(K_LOAD, path.as_bytes(), Duration::from_secs(30))?;
                let info: LoadedInfo = serde_json::from_slice(&info).map_err(|e| e.to_string())?;
                Ok((c, info))
            })();
            let Some(me) = me.upgrade() else { return };
            match result {
                Ok((c, info)) => {
                    let state = me.lock().state.clone();
                    if !state.is_empty() {
                        let _ = c.request(K_SET_STATE, &state, Duration::from_secs(10));
                    }
                    let mut g = me.lock();
                    g.client = Some(Arc::new(c));
                    g.info = Some(info);
                    g.error = None;
                    g.starting = false;
                }
                Err(e) => {
                    let mut g = me.lock();
                    g.error = Some(e);
                    g.starting = false;
                    g.retry_at = Some(Instant::now() + Duration::from_secs(10));
                }
            }
        });
    }

    /// Run one block through the plugin; untouched if it isn't ready or doesn't answer in time.
    pub fn process(self: &Arc<Self>, block: &mut [f32]) {
        let client = {
            let mut g = self.lock();
            match &g.client {
                Some(c) if c.alive.load(Ordering::Acquire) => c.clone(),
                Some(_) => {
                    // It crashed: say so, and start it again in a moment.
                    g.client = None;
                    g.error = Some("The plugin stopped; starting it again".into());
                    g.retry_at = Some(Instant::now() + Duration::from_secs(2));
                    return;
                }
                None => {
                    if !g.starting && g.retry_at.is_some_and(|t| Instant::now() >= t) {
                        g.retry_at = None;
                        drop(g);
                        self.start();
                    }
                    return;
                }
            }
        };
        match client.request(K_PROCESS, &f32s_to_bytes(block), Duration::from_millis(6)) {
            Ok(b) => {
                let out = bytes_to_f32s(&b);
                if out.len() == block.len() {
                    block.copy_from_slice(&out);
                }
            }
            Err(_) => {
                let mut g = self.lock();
                g.late += 1;
                if g.late == 200 {
                    g.error = Some("The plugin is too slow for live audio (blocks go through unprocessed)".into());
                }
            }
        }
    }

    fn client(&self) -> Result<Arc<Client>, String> {
        let g = self.lock();
        g.client.clone().ok_or_else(|| g.error.clone().unwrap_or_else(|| "The plugin is still starting".into()))
    }
}

impl Drop for Slot {
    /// Removed from its strip: the helper closes on its own thread (it may take a moment to close
    /// its window and unload), never on the audio thread.
    fn drop(&mut self) {
        let client = self.inner.get_mut().ok().and_then(|g| g.client.take());
        if let Some(c) = client {
            std::thread::spawn(move || drop(c));
        }
    }
}

fn registry() -> &'static Mutex<HashMap<String, Weak<Slot>>> {
    static R: OnceLock<Mutex<HashMap<String, Weak<Slot>>>> = OnceLock::new();
    R.get_or_init(Default::default)
}

/// The running instance for a strip's plugin, started if it isn't (kept across filter changes:
/// moving a slider elsewhere on the strip doesn't restart the plugin).
pub fn slot(desc: &VstDesc) -> Arc<Slot> {
    let mut r = registry().lock().unwrap_or_else(|e| e.into_inner());
    r.retain(|_, w| w.strong_count() > 0);
    if let Some(s) = r.get(&desc.id).and_then(Weak::upgrade) {
        if s.path == desc.path {
            return s;
        }
    }
    let s = Slot::new(desc);
    r.insert(desc.id.clone(), Arc::downgrade(&s));
    s
}

fn find(id: &str) -> Result<Arc<Slot>, String> {
    registry().lock().unwrap_or_else(|e| e.into_inner()).get(id).and_then(Weak::upgrade).ok_or_else(|| "That plugin isn't loaded".to_string())
}

/// How each loaded plugin is doing.
#[derive(Clone, Debug)]
pub struct SlotStatus {
    pub id: String,
    pub name: String,
    pub ready: bool,
    pub has_editor: bool,
    pub latency: u32,
    pub error: Option<String>,
    /// Its settings changed (in its window) since last asked: save its state.
    pub dirty: bool,
}

pub fn status() -> Vec<SlotStatus> {
    let slots: Vec<Arc<Slot>> = registry().lock().unwrap_or_else(|e| e.into_inner()).values().filter_map(Weak::upgrade).collect();
    slots
        .iter()
        .map(|s| {
            let g = s.lock();
            let info = g.info.clone().unwrap_or_default();
            SlotStatus {
                id: s.id.clone(),
                name: info.name,
                ready: g.client.as_ref().is_some_and(|c| c.alive.load(Ordering::Acquire)),
                has_editor: info.has_editor,
                latency: info.latency,
                error: g.error.clone(),
                dirty: g.client.as_ref().is_some_and(|c| c.dirty.swap(false, Ordering::AcqRel)),
            }
        })
        .collect()
}

/// The plugin's state (base64), to save with the scenes.
pub fn state(id: &str) -> Result<String, String> {
    let s = find(id)?;
    let b = s.client()?.request(K_GET_STATE, &[], Duration::from_secs(5))?;
    s.lock().state = b.clone();
    Ok(base64_encode(&b))
}

pub fn open_editor(id: &str) -> Result<(), String> {
    find(id)?.client()?.request(K_EDITOR, &[], Duration::from_secs(10)).map(|_| ())
}

pub fn params(id: &str) -> Result<Vec<ParamInfo>, String> {
    let b = find(id)?.client()?.request(K_PARAMS, &[], Duration::from_secs(5))?;
    serde_json::from_slice(&b).map_err(|e| e.to_string())
}

pub fn set_param(id: &str, param: u32, value: f64) -> Result<(), String> {
    let mut p = param.to_le_bytes().to_vec();
    p.extend_from_slice(&value.to_le_bytes());
    find(id)?.client()?.request(K_SET_PARAM, &p, Duration::from_secs(2)).map(|_| ())
}

// --- Finding plugins ---------------------------------------------------------------------------------

/// A plugin found on this computer.
#[derive(Clone, Debug)]
pub struct Found {
    pub path: String,
    pub name: String,
    pub vendor: String,
}

/// The standard VST3 folders.
pub fn folders() -> Vec<PathBuf> {
    let mut v = Vec::new();
    if cfg!(windows) {
        // The 64-bit common folder (not "Common Files (x86)": 32-bit plugins can't load in Metrr), and
        // the per-user folder the VST3 spec names.
        v.push(std::env::var_os("CommonProgramW6432").or_else(|| std::env::var_os("CommonProgramFiles")).map_or_else(|| PathBuf::from(r"C:\Program Files\Common Files"), PathBuf::from).join("VST3"));
        if let Some(d) = std::env::var_os("LOCALAPPDATA") {
            v.push(PathBuf::from(d).join(r"Programs\Common\VST3"));
        }
    } else if cfg!(target_os = "macos") {
        v.push(PathBuf::from("/Library/Audio/Plug-Ins/VST3"));
        if let Some(h) = std::env::var_os("HOME") {
            v.push(PathBuf::from(h).join("Library/Audio/Plug-Ins/VST3"));
        }
    } else {
        if let Some(h) = std::env::var_os("HOME") {
            v.push(PathBuf::from(h).join(".vst3"));
        }
        v.push(PathBuf::from("/usr/lib/vst3"));
        v.push(PathBuf::from("/usr/local/lib/vst3"));
    }
    v
}

/// Every .vst3 in these folders (two levels deep, as vendors put them in subfolders), named from
/// its moduleinfo.json when it has one. Plugins whose moduleinfo lists only instruments are left
/// out (a mixer strip wants effects). Nothing is loaded.
pub fn scan(dirs: &[PathBuf]) -> Vec<Found> {
    let mut out = Vec::new();
    fn rec(dir: &Path, depth: u32, out: &mut Vec<Found>) {
        let Ok(rd) = std::fs::read_dir(dir) else { return };
        for e in rd.flatten() {
            let p = e.path();
            if p.extension().is_some_and(|x| x.eq_ignore_ascii_case("vst3")) {
                if let Some(f) = describe(&p) {
                    out.push(f);
                }
            } else if p.is_dir() && depth < 2 {
                rec(&p, depth + 1, out);
            }
        }
    }
    for d in dirs {
        rec(d, 0, &mut out);
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    out.dedup_by(|a, b| a.path == b.path);
    out
}

fn describe(path: &Path) -> Option<Found> {
    let stem = path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let info = std::fs::read_to_string(path.join("Contents").join("Resources").join("moduleinfo.json")).ok().and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok());
    let (mut name, mut vendor) = (stem, String::new());
    if let Some(v) = info {
        if let Some(n) = v.get("Name").and_then(|n| n.as_str()) {
            name = n.to_string();
        }
        if let Some(n) = v.pointer("/Factory Info/Vendor").and_then(|n| n.as_str()) {
            vendor = n.to_string();
        }
        if let Some(classes) = v.get("Classes").and_then(|c| c.as_array()) {
            let audio: Vec<&serde_json::Value> = classes.iter().filter(|c| c.get("Category").and_then(|x| x.as_str()) == Some("Audio Module Class")).collect();
            let effect = audio.iter().any(|c| {
                let sub = c.get("Sub Categories").map(|s| s.to_string()).unwrap_or_default();
                sub.contains("Fx") || !sub.contains("Instrument")
            });
            if !audio.is_empty() && !effect {
                return None;
            }
            if let Some(n) = audio.first().and_then(|c| c.get("Name")).and_then(|n| n.as_str()) {
                if audio.len() == 1 {
                    name = n.to_string();
                }
            }
        }
    }
    Some(Found { path: path.to_string_lossy().into_owned(), name, vendor })
}

// --- base64 (the saved state) ------------------------------------------------------------------------

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn base64_encode(b: &[u8]) -> String {
    let mut s = String::with_capacity(b.len().div_ceil(3) * 4);
    for c in b.chunks(3) {
        let n = (u32::from(c[0]) << 16) | (u32::from(*c.get(1).unwrap_or(&0)) << 8) | u32::from(*c.get(2).unwrap_or(&0));
        for k in 0..4 {
            if k <= c.len() {
                s.push(B64[((n >> (18 - 6 * k)) & 63) as usize] as char);
            } else {
                s.push('=');
            }
        }
    }
    s
}

pub fn base64_decode(s: &str) -> Vec<u8> {
    let val = |c: u8| B64.iter().position(|&x| x == c).map(|p| p as u32);
    let clean: Vec<u8> = s.bytes().filter(|c| !c.is_ascii_whitespace() && *c != b'=').collect();
    let mut out = Vec::with_capacity(clean.len() * 3 / 4);
    for c in clean.chunks(4) {
        let v: Vec<u32> = c.iter().filter_map(|&x| val(x)).collect();
        if v.len() < 2 {
            break;
        }
        let n = v.iter().enumerate().fold(0u32, |n, (i, x)| n | (x << (18 - 6 * i)));
        out.push((n >> 16) as u8);
        if v.len() > 2 {
            out.push((n >> 8) as u8);
        }
        if v.len() > 3 {
            out.push(n as u8);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_round_trips() {
        for len in 0..40 {
            let b: Vec<u8> = (0..len).map(|i| (i * 37 + 11) as u8).collect();
            assert_eq!(base64_decode(&base64_encode(&b)), b, "len {len}");
        }
        assert_eq!(base64_encode(b"Metrr"), "TWV0cnI=");
    }

    #[test]
    fn frames_go_both_ways() {
        let mut buf = Vec::new();
        write_frame(&mut buf, K_PROCESS, 42, &f32s_to_bytes(&[0.5, -0.25])).unwrap();
        let (k, id, p) = read_frame(&mut buf.as_slice()).unwrap();
        assert_eq!((k, id, bytes_to_f32s(&p)), (K_PROCESS, 42, vec![0.5, -0.25]));
    }

    #[test]
    fn scan_names_plugins_and_skips_instruments() {
        let root = std::env::temp_dir().join(format!("metrr-vst-scan-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let mk = |rel: &str, info: Option<&str>| {
            let p = root.join(rel);
            std::fs::create_dir_all(p.join("Contents/Resources")).unwrap();
            if let Some(i) = info {
                std::fs::write(p.join("Contents/Resources/moduleinfo.json"), i).unwrap();
            }
        };
        mk("Vendor/Comp.vst3", Some(r#"{"Name":"Comp Bundle","Factory Info":{"Vendor":"Acme"},"Classes":[{"Category":"Audio Module Class","Name":"Acme Comp","Sub Categories":["Fx","Dynamics"]}]}"#));
        mk("Synth.vst3", Some(r#"{"Name":"Synth","Classes":[{"Category":"Audio Module Class","Name":"Synth","Sub Categories":["Instrument","Synth"]}]}"#));
        mk("Plain.vst3", None);
        let found = scan(std::slice::from_ref(&root));
        let names: Vec<(String, String)> = found.iter().map(|f| (f.name.clone(), f.vendor.clone())).collect();
        assert_eq!(names, vec![("Acme Comp".into(), "Acme".into()), ("Plain".into(), String::new())]);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A slot whose helper can't start says so instead of stopping the sound.
    #[test]
    fn a_plugin_that_cannot_start_leaves_audio_alone() {
        std::env::remove_var("METRR_VST_HELPER");
        let s = slot(&VstDesc { id: "t1".into(), path: "/nope.vst3".into(), enabled: true, state: String::new() });
        let mut block = vec![0.25f32; BLOCK_FRAMES * CHANNELS];
        let until = Instant::now() + Duration::from_secs(3);
        while s.lock().error.is_none() && Instant::now() < until {
            s.process(&mut block);
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(block.iter().all(|v| *v == 0.25), "untouched");
        assert!(s.lock().error.as_deref().unwrap_or("").contains("helper"));
        assert!(status().iter().any(|st| st.id == "t1" && !st.ready));
    }

    /// With a real plugin (METRR_TEST_VST = a .vst3, plus METRR_VST_HELPER / METRR_VST_SCRIPT, e.g.
    /// node and engine/vst-helper.js): it loads, changes the sound, lists and sets parameters, and its
    /// state comes back. Run on its own: `cargo test --release real_plugin -- --ignored`.
    #[test]
    #[ignore]
    fn real_plugin_runs_in_the_helper() {
        let Ok(path) = std::env::var("METRR_TEST_VST") else { return };
        let s = slot(&VstDesc { id: "real".into(), path, enabled: true, state: String::new() });
        let until = Instant::now() + Duration::from_secs(15);
        let mut block = vec![0.0f32; BLOCK_FRAMES * CHANNELS];
        while !status().iter().any(|st| st.id == "real" && st.ready) && Instant::now() < until {
            s.process(&mut block);
            std::thread::sleep(Duration::from_millis(20));
        }
        let st = status().into_iter().find(|st| st.id == "real").expect("listed");
        assert!(st.ready, "loaded: {:?}", st.error);
        let ps = params("real").expect("params");
        assert!(!ps.is_empty(), "has parameters");
        let gain = ps[0].id;
        set_param("real", gain, 0.0).expect("set"); // all the way down
        let saved = state("real").expect("state");
        assert!(!saved.is_empty());
        // Feed blocks until the plugin's smoothing settles, then the sound is quieter.
        let mut last = 0.0f32;
        for _ in 0..200 {
            let mut b = vec![0.5f32; BLOCK_FRAMES * CHANNELS];
            s.process(&mut b);
            last = b[b.len() - 1];
        }
        assert!(last.abs() < 0.1, "turned down: {last}");
        let shown = params("real").unwrap().into_iter().find(|p| p.id == gain).unwrap();
        eprintln!("{} = {} ({})", shown.name, shown.value, shown.display);
        assert!(shown.value < 0.01);
        drop(s);
    }
}
