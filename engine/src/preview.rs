//! Preview sizing. The compositor renders the preview on the GPU at this size.

/// Output size for a preview of `src_w` x `src_h` that is `target_w` wide (keeps aspect, even dims).
pub fn preview_size(src_w: u32, src_h: u32, target_w: u32) -> (u32, u32) {
    if src_w == 0 || src_h == 0 {
        return (0, 0);
    }
    let w = target_w.min(src_w).max(2) & !1;
    let h = ((u64::from(src_h) * u64::from(w) / u64::from(src_w)) as u32).max(2) & !1;
    (w, h)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn size_keeps_aspect_and_is_even() {
        assert_eq!(preview_size(1920, 1080, 960), (960, 540));
        assert_eq!(preview_size(2560, 1440, 961), (960, 540));
        assert_eq!(preview_size(3440, 1440, 960), (960, 400));
        assert_eq!(preview_size(800, 600, 960), (800, 600));
    }
}
