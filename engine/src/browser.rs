//! Browser sources: Electron renders each page off-screen and pushes its frames here by id.
//! The engine keeps one frame slot per page; the UI side owns the actual browser windows.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use crate::compositor::PixelFormat;
use crate::sources::FrameSlot;

fn registry() -> &'static Mutex<HashMap<String, Arc<FrameSlot>>> {
    static REG: OnceLock<Mutex<HashMap<String, Arc<FrameSlot>>>> = OnceLock::new();
    REG.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Keeps a page's slot registered while its source exists.
pub struct Registration {
    id: String,
    slot: Arc<FrameSlot>,
}

impl Drop for Registration {
    fn drop(&mut self) {
        let mut reg = registry().lock().unwrap_or_else(|p| p.into_inner());
        // Only remove our own slot: a replacement source for the same page may already be in.
        if reg.get(&self.id).is_some_and(|s| Arc::ptr_eq(s, &self.slot)) {
            reg.remove(&self.id);
        }
    }
}

pub fn register(id: &str, slot: Arc<FrameSlot>) -> Registration {
    registry().lock().unwrap_or_else(|p| p.into_inner()).insert(id.to_string(), slot.clone());
    Registration { id: id.to_string(), slot }
}

/// Push one BGRA frame. Returns whether anyone is watching (the page may pause painting if not).
pub fn push_frame(id: &str, width: u32, height: u32, bgra: &[u8]) -> bool {
    let slot = registry().lock().unwrap_or_else(|p| p.into_inner()).get(id).cloned();
    let Some(slot) = slot else { return false };
    let len = width as usize * height as usize * 4;
    if width == 0 || height == 0 || bgra.len() < len {
        return slot.is_active();
    }
    if slot.is_active() {
        slot.write(width, height, PixelFormat::Bgra8, |buf| {
            buf.clear();
            buf.extend_from_slice(&bgra[..len]);
        });
    }
    slot.is_active()
}

/// Ids of the browser sources the engine currently has (the UI keeps a page alive for each).
pub fn ids() -> Vec<String> {
    registry().lock().unwrap_or_else(|p| p.into_inner()).keys().cloned().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_reach_the_registered_slot() {
        let slot = FrameSlot::new();
        let reg = register("page-1", slot.clone());
        assert!(push_frame("page-1", 2, 1, &[1, 2, 3, 4, 5, 6, 7, 8]));
        assert!(!push_frame("nope", 2, 1, &[0; 8]));
        drop(reg);
        assert!(!push_frame("page-1", 2, 1, &[0; 8]), "unregistered when the source goes away");
    }
}
