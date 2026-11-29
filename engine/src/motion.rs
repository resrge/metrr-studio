//! Movement: items animating in and out when shown or hidden, and the Move transition (items that
//! are in both scenes glide to their new place; the rest fade).

use std::collections::HashMap;
use std::time::{Duration, Instant};

use serde::Deserialize;

use crate::compositor::DrawItem;
use crate::scene::{SceneDesc, Transform};

/// How an item appears or disappears. `kind`: "" (instantly), "fade", "zoom", "pop",
/// "slide-left", "slide-right", "slide-up", "slide-down".
#[derive(Deserialize, Debug, Clone, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ItemAnim {
    pub kind: String,
    pub ms: u32,
}

impl ItemAnim {
    fn active(&self) -> bool {
        !self.kind.is_empty() && self.ms > 0
    }
}

pub fn ease_in_out(t: f32) -> f32 {
    let t = t.clamp(0.0, 1.0);
    if t < 0.5 {
        4.0 * t * t * t
    } else {
        1.0 - (-2.0 * t + 2.0).powi(3) / 2.0
    }
}

fn ease_out(t: f32) -> f32 {
    1.0 - (1.0 - t.clamp(0.0, 1.0)).powi(3)
}

/// Ease out with a little overshoot.
fn ease_back(t: f32) -> f32 {
    let t = t.clamp(0.0, 1.0);
    let c1 = 1.70158;
    let c3 = c1 + 1.0;
    1.0 + c3 * (t - 1.0).powi(3) + c1 * (t - 1.0).powi(2)
}

fn lerp(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}

/// Where an item is drawn: its box, centre and size on the canvas.
fn size(item: &DrawItem<'_>) -> (f32, f32) {
    let t = &item.transform;
    let w = (item.source_width - t.crop_left - t.crop_right).max(0.0) * t.scale_x;
    let h = (item.source_height - t.crop_top - t.crop_bottom).max(0.0) * t.scale_y;
    (w, h)
}

/// Scale an item around its own centre.
fn scaled(item: &mut DrawItem<'_>, s: f32) {
    let (w, h) = size(item);
    let t = &mut item.transform;
    t.x += w * (1.0 - s) / 2.0;
    t.y += h * (1.0 - s) / 2.0;
    t.scale_x *= s;
    t.scale_y *= s;
}

/// `p`: 0 = fully out, 1 = fully in. `entering` picks the easing (in: settle; out: speed away).
pub fn apply(item: &mut DrawItem<'_>, kind: &str, p: f32, entering: bool, canvas: (f32, f32)) {
    let e = if entering { ease_out(p) } else { 1.0 - ease_out(1.0 - p) };
    let (w, h) = size(item);
    match kind {
        "fade" => item.alpha *= e,
        "zoom" => {
            scaled(item, e.max(0.001));
            item.alpha *= e.min(1.0);
        }
        "pop" => {
            let s = if entering { ease_back(p) } else { e };
            scaled(item, s.max(0.001));
            item.alpha *= (p * 3.0).min(1.0);
        }
        // Slides travel from just off the nearest canvas edge in that direction.
        "slide-left" => item.transform.x -= (item.transform.x + w.abs()) * (1.0 - e),
        "slide-right" => item.transform.x += (canvas.0 - item.transform.x) * (1.0 - e),
        "slide-up" => item.transform.y -= (item.transform.y + h.abs()) * (1.0 - e),
        "slide-down" => item.transform.y += (canvas.1 - item.transform.y) * (1.0 - e),
        _ => {}
    }
}

/// Remembers when each item was last shown or hidden, to play its animation.
#[derive(Default)]
pub struct Visibility {
    /// (scene id, item id) -> (visible, when that became so).
    seen: HashMap<(String, String), (bool, Instant)>,
}

impl Visibility {
    /// Note changes in a scene's items. Items seen for the first time don't animate.
    pub fn update(&mut self, scene: &SceneDesc, now: Instant) {
        let long_ago = now.checked_sub(Duration::from_secs(3600)).unwrap_or(now);
        for it in &scene.items {
            let key = (scene.id.clone(), it.id.clone());
            match self.seen.get_mut(&key) {
                Some(entry) if entry.0 != it.visible => *entry = (it.visible, now),
                Some(_) => {}
                None => {
                    self.seen.insert(key, (it.visible, long_ago));
                }
            }
        }
    }

    pub fn forget_except(&mut self, scenes: &[SceneDesc]) {
        self.seen.retain(|(s, i), _| scenes.iter().any(|sc| &sc.id == s && sc.items.iter().any(|it| &it.id == i)));
    }

    /// For an item: None = don't draw; Some(None) = draw as is; Some(Some((kind, p, entering))).
    pub fn state<'s>(&self, scene: &str, item: &'s crate::scene::ItemDesc, now: Instant) -> Option<Option<(&'s str, f32, bool)>> {
        let Some(&(visible, since)) = self.seen.get(&(scene.to_string(), item.id.clone())) else {
            return item.visible.then_some(None);
        };
        let anim = if visible { &item.show_anim } else { &item.hide_anim };
        let elapsed = now.saturating_duration_since(since).as_secs_f32() * 1000.0;
        let running = anim.active() && elapsed < anim.ms as f32;
        match (visible, running) {
            (true, false) => Some(None),
            (false, false) => None,
            (true, true) => Some(Some((anim.kind.as_str(), elapsed / anim.ms as f32, true))),
            (false, true) => Some(Some((anim.kind.as_str(), 1.0 - elapsed / anim.ms as f32, false))),
        }
    }
}

/// The Move transition at `p` (0..1): items in both scenes (same source) glide from where they
/// were to where they're going; ones only in the old scene fade out underneath, new ones fade in.
pub fn move_frame<'a>(from: &[DrawItem<'a>], to: &[DrawItem<'a>], from_keys: &[String], to_keys: &[String], p: f32) -> Vec<DrawItem<'a>> {
    let e = ease_in_out(p);
    let mut used = vec![false; from.len()];
    let mut pairs: Vec<Option<usize>> = Vec::with_capacity(to.len());
    for key in to_keys {
        let m = from_keys.iter().enumerate().position(|(i, k)| !used[i] && k == key);
        if let Some(i) = m {
            used[i] = true;
        }
        pairs.push(m);
    }
    let mut out: Vec<DrawItem<'a>> = Vec::with_capacity(from.len() + to.len());
    for (i, item) in from.iter().enumerate() {
        if !used[i] {
            out.push(DrawItem { alpha: item.alpha * (1.0 - e), transform: item.transform, ..*item });
        }
    }
    for (j, item) in to.iter().enumerate() {
        match pairs[j] {
            Some(i) => {
                let a = &from[i].transform;
                let b = &item.transform;
                // Interpolate the visible box (not the raw transform) so items with different
                // crops still move smoothly.
                let transform = Transform {
                    x: lerp(a.x, b.x, e),
                    y: lerp(a.y, b.y, e),
                    scale_x: lerp(a.scale_x, b.scale_x, e),
                    scale_y: lerp(a.scale_y, b.scale_y, e),
                    rotation: lerp(a.rotation, b.rotation, e),
                    crop_left: lerp(a.crop_left, b.crop_left, e),
                    crop_top: lerp(a.crop_top, b.crop_top, e),
                    crop_right: lerp(a.crop_right, b.crop_right, e),
                    crop_bottom: lerp(a.crop_bottom, b.crop_bottom, e),
                };
                out.push(DrawItem { transform, alpha: lerp(from[i].alpha, item.alpha, e), ..*item });
            }
            None => out.push(DrawItem { alpha: item.alpha * e, transform: item.transform, ..*item }),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn eases_start_and_end_where_they_should() {
        for f in [ease_in_out, ease_out, ease_back] {
            assert!(f(0.0).abs() < 1e-4);
            assert!((f(1.0) - 1.0).abs() < 1e-4);
        }
        assert!(ease_back(0.8) > 1.0, "pop overshoots a little");
    }
}
