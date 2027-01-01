//! Background removal (0.23): MediaPipe Selfie Segmentation (Apache-2.0), run by ONNX Runtime
//! (MIT) on one worker thread. The effect hands over a 256×256 RGBA copy of the picture; the
//! worker answers with a 256×256 person mask (0 background … 255 person), smoothed over time so the
//! edge doesn't flicker. ONNX Runtime is loaded on first use from `METRR_ORT_PATH` (Metrr sets it
//! to the copy next to engine.node); the model from `METRR_SEG_MODEL`. Missing either: the effect
//! leaves the picture alone and `error()` says why.

use std::path::PathBuf;
use std::sync::mpsc::{self, SyncSender, TrySendError};
use std::sync::{Arc, Mutex, OnceLock};

/// The model's input and output size (square).
pub const SIZE: u32 = 256;

/// What one source's segmentation shares with the effect.
#[derive(Default)]
pub struct SegShared {
    /// The newest mask, taken by the effect (SIZE × SIZE, one byte per pixel).
    pub mask: Mutex<Option<Vec<u8>>>,
    /// The previous result, for smoothing.
    prev: Mutex<Option<Vec<f32>>>,
}

struct Job {
    rgba: Vec<u8>,
    out: Arc<SegShared>,
}

static WORKER: OnceLock<SyncSender<Job>> = OnceLock::new();
static ERROR: Mutex<Option<String>> = Mutex::new(None);

/// Why background removal can't run, if it can't.
pub fn error() -> Option<String> {
    ERROR.lock().ok().and_then(|e| e.clone())
}

fn set_error(e: String) {
    if let Ok(mut g) = ERROR.lock() {
        *g = Some(e);
    }
}

/// Queue a picture (SIZE × SIZE RGBA, rows top to bottom). False when the worker is still busy
/// with earlier ones (this frame is skipped; the last mask stays).
pub fn submit(rgba: Vec<u8>, out: Arc<SegShared>) -> bool {
    let tx = WORKER.get_or_init(|| {
        let (tx, rx) = mpsc::sync_channel::<Job>(2);
        let _ = std::thread::Builder::new().name("metrr-segment".into()).spawn(move || {
            let session = open();
            if let Err(e) = &session {
                set_error(e.clone());
            }
            let mut session = session.ok();
            while let Ok(job) = rx.recv() {
                if let Some(s) = session.as_mut() {
                    match run(s, &job.rgba) {
                        Ok(raw) => publish(&job.out, raw),
                        Err(e) => {
                            set_error(e);
                            session = None;
                        }
                    }
                }
            }
        });
        tx
    });
    match tx.try_send(Job { rgba, out }) {
        Ok(()) => true,
        Err(TrySendError::Full(_) | TrySendError::Disconnected(_)) => false,
    }
}

fn paths() -> (Option<PathBuf>, Option<PathBuf>) {
    let env = |k: &str| std::env::var_os(k).map(PathBuf::from).filter(|p| p.exists());
    (env("METRR_ORT_PATH"), env("METRR_SEG_MODEL"))
}

/// Load ONNX Runtime once (from `METRR_ORT_PATH`), for every model Metrr runs (background
/// removal, live captions).
pub fn runtime() -> Result<(), String> {
    static LOADED: OnceLock<Result<(), String>> = OnceLock::new();
    LOADED
        .get_or_init(|| {
            let lib = std::env::var_os("METRR_ORT_PATH").map(PathBuf::from).filter(|p| p.exists()).ok_or("ONNX Runtime wasn't found next to the engine")?;
            // Loading a library that isn't ONNX Runtime (or a too-old one) can panic inside ort.
            std::panic::catch_unwind(move || ort::init_from(lib.to_string_lossy().to_string()).commit().map(|_| ()).map_err(|e| format!("Couldn't load ONNX Runtime: {e}")))
                .unwrap_or_else(|_| Err("ONNX Runtime couldn't be loaded".into()))
        })
        .clone()
}

/// Open a model with ONNX Runtime (loaded first if needed).
pub fn session(model: &std::path::Path, threads: usize) -> Result<ort::session::Session, String> {
    runtime()?;
    let model = model.to_path_buf();
    std::panic::catch_unwind(move || {
        ort::session::Session::builder()
            .and_then(|b| b.with_intra_threads(threads))
            .and_then(|b| b.commit_from_file(&model))
            .map_err(|e| format!("Couldn't open {}: {e}", model.file_name().map_or_else(String::new, |n| n.to_string_lossy().into_owned())))
    })
    .unwrap_or_else(|_| Err("ONNX Runtime failed opening a model".into()))
}

fn open() -> Result<ort::session::Session, String> {
    let (lib, model) = paths();
    lib.ok_or("Background removal needs ONNX Runtime, which wasn't found next to the engine")?;
    let model = model.ok_or("Background removal's model (selfie_segmentation.onnx) wasn't found")?;
    session(&model, 2).map_err(|e| format!("Background removal: {e}"))
}

fn run(session: &mut ort::session::Session, rgba: &[u8]) -> Result<Vec<f32>, String> {
    let n = (SIZE * SIZE) as usize;
    if rgba.len() < n * 4 {
        return Err("Background removal got a picture of the wrong size".into());
    }
    let mut data = Vec::with_capacity(n * 3);
    for px in rgba.chunks_exact(4).take(n) {
        data.extend_from_slice(&[f32::from(px[0]) / 255.0, f32::from(px[1]) / 255.0, f32::from(px[2]) / 255.0]);
    }
    let name = session.inputs.first().map(|i| i.name.clone()).ok_or("The model has no input")?;
    let input = ort::value::Tensor::from_array(([1usize, SIZE as usize, SIZE as usize, 3], data.into_boxed_slice())).map_err(|e| e.to_string())?;
    let outputs = session.run(ort::inputs![name.as_str() => input]).map_err(|e| format!("Background removal failed: {e}"))?;
    let (_, values) = outputs[0].try_extract_tensor::<f32>().map_err(|e| e.to_string())?;
    if values.len() < n {
        return Err("The background removal model answered with the wrong size".into());
    }
    Ok(values[..n].to_vec())
}

/// Smooth over time (the edge flickers otherwise) and hand the mask to the effect.
fn publish(out: &SegShared, raw: Vec<f32>) {
    let mut prev = out.prev.lock().unwrap_or_else(|e| e.into_inner());
    let blended: Vec<f32> = match prev.as_ref() {
        Some(p) if p.len() == raw.len() => raw.iter().zip(p).map(|(n, o)| o * 0.4 + n * 0.6).collect(),
        _ => raw,
    };
    let mask: Vec<u8> = blended.iter().map(|v| (v.clamp(0.0, 1.0) * 255.0).round() as u8).collect();
    *prev = Some(blended);
    drop(prev);
    if let Ok(mut m) = out.mask.lock() {
        *m = Some(mask);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// With ONNX Runtime and the model present (METRR_ORT_PATH, METRR_SEG_MODEL), the model runs
    /// and answers with a 256×256 mask.
    #[test]
    fn runs_the_model_when_the_runtime_is_here() {
        let (Some(_), Some(_)) = paths() else {
            eprintln!("skipped: set METRR_ORT_PATH and METRR_SEG_MODEL to run it");
            return;
        };
        let mut s = open().expect("opens");
        let mut rgba = vec![20u8; (SIZE * SIZE * 4) as usize];
        for y in 0..SIZE as i32 {
            for x in 0..SIZE as i32 {
                let (dx, dy) = (x - 128, y - 110);
                if dx * dx + dy * dy < 60 * 60 || (dy > 40 && dx.abs() < 90) {
                    let i = ((y as u32 * SIZE + x as u32) * 4) as usize;
                    rgba[i..i + 3].copy_from_slice(&[230, 180, 150]);
                }
            }
        }
        let m = run(&mut s, &rgba).expect("runs");
        assert_eq!(m.len(), (SIZE * SIZE) as usize);
        // (A drawn shape isn't a person, so only the shape of the answer is checked here.)
        assert!(m.iter().all(|v| (0.0..=1.0).contains(v)), "a probability per pixel");
        assert!(m[0] < 0.5, "an empty corner is background");
        let out = SegShared::default();
        publish(&out, m);
        assert!(out.mask.lock().unwrap().as_ref().is_some_and(|v| v.len() == (SIZE * SIZE) as usize));
    }
}
