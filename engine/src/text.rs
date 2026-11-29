//! Text rendering for the Text source: any installed font (cosmic-text shaping + swash
//! rasterising), with outline, drop shadow and a top-to-bottom gradient done on the CPU.
//! Text only re-renders when its settings or its file change, so the cost is tiny.

use std::sync::{Mutex, OnceLock};

use cosmic_text::{Align, Attrs, Buffer, Color, Family, FontSystem, Metrics, Shaping, Style, SwashCache, Weight};

pub struct TextStyle<'a> {
    pub text: &'a str,
    pub font: &'a str,
    pub size: f32,
    pub bold: bool,
    pub italic: bool,
    pub color: [u8; 4],
    /// Bottom colour of a vertical gradient (top is `color`).
    pub gradient: Option<[u8; 4]>,
    /// Outline thickness in pixels (0 = none).
    pub outline: f32,
    pub outline_color: [u8; 4],
    pub shadow: bool,
    pub shadow_color: [u8; 4],
    /// "left", "center" or "right".
    pub align: &'a str,
    /// Wrap width in pixels (0 = no wrapping).
    pub wrap: u32,
}

fn fonts() -> &'static Mutex<(FontSystem, SwashCache)> {
    static FONTS: OnceLock<Mutex<(FontSystem, SwashCache)>> = OnceLock::new();
    FONTS.get_or_init(|| Mutex::new((FontSystem::new(), SwashCache::new())))
}

/// Installed font families, sorted.
pub fn list_fonts() -> Vec<String> {
    let mut guard = fonts().lock().unwrap_or_else(|p| p.into_inner());
    let mut names: Vec<String> = guard
        .0
        .db_mut()
        .faces()
        .filter_map(|f| f.families.first().map(|(name, _)| name.clone()))
        .collect();
    names.sort_by_key(|n| n.to_lowercase());
    names.dedup();
    names
}

/// Render to a tightly packed RGBA image (straight alpha). Returns (width, height, pixels).
pub fn render(style: &TextStyle<'_>) -> (u32, u32, Vec<u8>) {
    let size = style.size.clamp(4.0, 1000.0);
    let mut guard = fonts().lock().unwrap_or_else(|p| p.into_inner());
    let (fs, cache) = &mut *guard;

    let mut buffer = Buffer::new(fs, Metrics::new(size, (size * 1.25).round()));
    buffer.set_size(if style.wrap > 0 { Some(style.wrap as f32) } else { None }, None);
    let attrs = Attrs::new()
        .family(if style.font.is_empty() { Family::SansSerif } else { Family::Name(style.font) })
        .weight(if style.bold { Weight::BOLD } else { Weight::NORMAL })
        .style(if style.italic { Style::Italic } else { Style::Normal });
    let align = match style.align {
        "center" => Align::Center,
        "right" => Align::Right,
        _ => Align::Left,
    };
    let text = if style.text.is_empty() { " " } else { style.text };
    buffer.set_text(text, &attrs, Shaping::Advanced, Some(align));
    buffer.shape_until_scroll(fs, false);

    let mut text_w = 0f32;
    let mut text_h = 0f32;
    for run in buffer.layout_runs() {
        text_w = text_w.max(run.line_w);
        text_h = text_h.max(run.line_top + run.line_height);
    }
    if style.wrap > 0 && align != Align::Left {
        text_w = style.wrap as f32;
    }
    let outline = style.outline.clamp(0.0, 40.0);
    let shadow_off = if style.shadow { (size * 0.06).max(2.0) } else { 0.0 };
    let shadow_blur = if style.shadow { (size * 0.05).clamp(1.0, 12.0) } else { 0.0 };
    let pad = (outline + shadow_off + shadow_blur * 2.0).ceil() as i32 + 2;
    let w = (text_w.ceil() as i32 + pad * 2).max(1) as usize;
    let h = (text_h.ceil() as i32 + pad * 2).max(1) as usize;

    // Glyph coverage.
    let mut fill = vec![0f32; w * h];
    buffer.draw(fs, cache, Color::rgba(255, 255, 255, 255), |x, y, rw, rh, c| {
        let a = f32::from(c.a()) / 255.0;
        for yy in y..y + rh as i32 {
            for xx in x..x + rw as i32 {
                let (px, py) = (xx + pad, yy + pad);
                if px >= 0 && py >= 0 && (px as usize) < w && (py as usize) < h {
                    let i = py as usize * w + px as usize;
                    fill[i] = fill[i].max(a);
                }
            }
        }
    });

    let outline_mask = if outline > 0.0 { dilate(&fill, w, h, outline) } else { fill.clone() };
    let shadow_mask = if style.shadow {
        let shifted = shift(&outline_mask, w, h, shadow_off.round() as i32);
        box_blur(&shifted, w, h, shadow_blur.round() as usize)
    } else {
        Vec::new()
    };

    let mut out = vec![0u8; w * h * 4];
    for y in 0..h {
        let fill_color = match style.gradient {
            Some(bottom) => {
                let t = ((y as f32 - pad as f32) / text_h.max(1.0)).clamp(0.0, 1.0);
                lerp(style.color, bottom, t)
            }
            None => style.color,
        };
        for x in 0..w {
            let i = y * w + x;
            let mut px = [0f32; 4]; // premultiplied while compositing
            let mut over = |c: [u8; 4], a: f32| {
                let a = a * f32::from(c[3]) / 255.0;
                for k in 0..3 {
                    px[k] = f32::from(c[k]) / 255.0 * a + px[k] * (1.0 - a);
                }
                px[3] = a + px[3] * (1.0 - a);
            };
            if style.shadow {
                over(style.shadow_color, shadow_mask[i]);
            }
            if outline > 0.0 {
                over(style.outline_color, outline_mask[i]);
            }
            over(fill_color, fill[i]);
            let a = px[3];
            if a > 0.0 {
                for k in 0..3 {
                    out[i * 4 + k] = ((px[k] / a) * 255.0).round().clamp(0.0, 255.0) as u8;
                }
                out[i * 4 + 3] = (a * 255.0).round() as u8;
            }
        }
    }
    (w as u32, h as u32, out)
}

fn lerp(a: [u8; 4], b: [u8; 4], t: f32) -> [u8; 4] {
    std::array::from_fn(|k| (f32::from(a[k]) + (f32::from(b[k]) - f32::from(a[k])) * t).round() as u8)
}

/// Grow the mask by `r` pixels (round brush), for outlines.
fn dilate(mask: &[f32], w: usize, h: usize, r: f32) -> Vec<f32> {
    let ri = r.ceil() as i32;
    let offsets: Vec<(i32, i32, f32)> = (-ri..=ri)
        .flat_map(|dy| (-ri..=ri).map(move |dx| (dx, dy)))
        .filter_map(|(dx, dy)| {
            let d = ((dx * dx + dy * dy) as f32).sqrt();
            // Soft edge on the last pixel keeps outlines smooth.
            let weight = (r + 0.5 - d).clamp(0.0, 1.0);
            (weight > 0.0).then_some((dx, dy, weight))
        })
        .collect();
    let mut out = vec![0f32; w * h];
    for y in 0..h as i32 {
        for x in 0..w as i32 {
            let a = mask[y as usize * w + x as usize];
            if a <= 0.0 {
                continue;
            }
            for &(dx, dy, weight) in &offsets {
                let (nx, ny) = (x + dx, y + dy);
                if nx >= 0 && ny >= 0 && (nx as usize) < w && (ny as usize) < h {
                    let i = ny as usize * w + nx as usize;
                    out[i] = out[i].max(a * weight);
                }
            }
        }
    }
    out
}

fn shift(mask: &[f32], w: usize, h: usize, by: i32) -> Vec<f32> {
    let mut out = vec![0f32; w * h];
    for y in 0..h as i32 {
        for x in 0..w as i32 {
            let (sx, sy) = (x - by, y - by);
            if sx >= 0 && sy >= 0 {
                out[y as usize * w + x as usize] = mask[sy as usize * w + sx as usize];
            }
        }
    }
    out
}

/// Two-pass box blur (approximately Gaussian after a couple of passes).
fn box_blur(mask: &[f32], w: usize, h: usize, r: usize) -> Vec<f32> {
    if r == 0 {
        return mask.to_vec();
    }
    let mut a = mask.to_vec();
    let mut b = vec![0f32; w * h];
    for _ in 0..2 {
        for y in 0..h {
            for x in 0..w {
                let (lo, hi) = (x.saturating_sub(r), (x + r).min(w - 1));
                let sum: f32 = a[y * w + lo..=y * w + hi].iter().sum();
                b[y * w + x] = sum / (hi - lo + 1) as f32;
            }
        }
        for x in 0..w {
            for y in 0..h {
                let (lo, hi) = (y.saturating_sub(r), (y + r).min(h - 1));
                let sum: f32 = (lo..=hi).map(|yy| b[yy * w + x]).sum();
                a[y * w + x] = sum / (hi - lo + 1) as f32;
            }
        }
    }
    a
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_text_with_effects() {
        let style = TextStyle {
            text: "Hello Metrr",
            font: "",
            size: 48.0,
            bold: true,
            italic: false,
            color: [255, 255, 255, 255],
            gradient: Some([255, 80, 200, 255]),
            outline: 3.0,
            outline_color: [0, 0, 0, 255],
            shadow: true,
            shadow_color: [0, 0, 0, 160],
            align: "left",
            wrap: 0,
        };
        let (w, h, px) = render(&style);
        if list_fonts().is_empty() {
            return; // no fonts on this machine
        }
        assert!(w > 200 && h > 40, "size {w}x{h}");
        assert_eq!(px.len(), (w * h * 4) as usize);
        let opaque = px.chunks(4).filter(|p| p[3] == 255).count();
        assert!(opaque > 500, "text drew pixels ({opaque})");
        // Some fully opaque black (outline) and some white-ish (fill top).
        assert!(px.chunks(4).any(|p| p[3] == 255 && p[0] < 30 && p[1] < 30));
        assert!(px.chunks(4).any(|p| p[3] == 255 && p[0] > 230 && p[1] > 200));
    }
}
