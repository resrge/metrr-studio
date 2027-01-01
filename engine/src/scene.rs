//! Scene collection sent from the UI as JSON. The UI owns names and persistence; the engine
//! needs every scene's items (so captures can stay running across scene switches) and which
//! scene is live. Items are in draw order, bottom first.

use serde::Deserialize;

#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct CollectionDesc {
    #[serde(default)]
    pub current: String,
    /// Studio Mode: the scene shown in the edit (Preview) pane. Empty when Studio Mode is off.
    #[serde(default)]
    pub studio: String,
    #[serde(default)]
    pub scenes: Vec<SceneDesc>,
    /// Default transition between scenes.
    #[serde(default)]
    pub transition: TransitionDesc,
    /// Cameras to keep running even when no scene shows them (no sensor start-up wait when
    /// you switch back to them).
    #[serde(default)]
    pub keep_cameras: Vec<KeepCamera>,
    /// A second, upright canvas for Shorts / TikTok / Reels, made from the same scenes.
    #[serde(default)]
    pub vertical: VerticalCanvas,
    /// Multiview: every scene drawn small (for the Multiview view and projector).
    #[serde(default)]
    pub multiview: MultiviewDesc,
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct MultiviewDesc {
    pub enabled: bool,
    /// Width of each scene's picture, in pixels.
    pub cell_width: u32,
    /// How often the scene pictures update.
    pub fps: u32,
}

impl Default for MultiviewDesc {
    fn default() -> Self {
        Self { enabled: false, cell_width: 384, fps: 10 }
    }
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct VerticalCanvas {
    pub enabled: bool,
    pub width: u32,
    pub height: u32,
}

impl Default for VerticalCanvas {
    fn default() -> Self {
        Self { enabled: false, width: 1080, height: 1920 }
    }
}

impl VerticalCanvas {
    /// Even, sane size.
    pub fn size(&self) -> (u32, u32) {
        (self.width.clamp(144, 4320) & !1, self.height.clamp(256, 7680) & !1)
    }
}

/// An item's own place on the vertical canvas (without one it keeps its layout, scaled to fit
/// the width and centred).
#[derive(Deserialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct VerticalItem {
    pub transform: Transform,
    pub visible: bool,
}

impl Default for VerticalItem {
    fn default() -> Self {
        Self { transform: Transform::default(), visible: true }
    }
}

/// A camera kept running: the same settings its sources use, so they share the one capture.
#[derive(Deserialize, Debug, Clone, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct KeepCamera {
    pub device: String,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
}

impl KeepCamera {
    pub fn desc(&self) -> SourceDesc {
        SourceDesc::Camera { device: self.device.clone(), width: self.width, height: self.height, fps: self.fps, deactivate_when_hidden: false }
    }
}

/// How to switch scenes. `kind`: "cut", "fade", "slide", "swipe", "zoom", "iris", "glitch",
/// "stinger", "move" (shared items glide to their new place) or "scene" (another scene plays on
/// top as the transition; the cut happens underneath at `stinger_point_ms`).
#[derive(Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct TransitionDesc {
    pub kind: String,
    /// "left", "right", "up" or "down" (slide / swipe).
    pub direction: String,
    pub duration_ms: u32,
    /// Stinger video (ideally with transparency: WebM VP9 or MOV ProRes 4444).
    pub stinger_path: String,
    /// When, into the stinger, the scene underneath switches.
    pub stinger_point_ms: u32,
    /// Media sound from a scene you leave (an intro song, say) fades out over this long instead
    /// of stopping dead. 0 = stop with the cut.
    pub audio_fade_ms: u32,
    /// Scene as transition: the scene to play on top.
    pub scene: String,
}

impl Default for TransitionDesc {
    fn default() -> Self {
        Self {
            kind: "fade".into(),
            direction: "left".into(),
            duration_ms: 300,
            stinger_path: String::new(),
            stinger_point_ms: 500,
            audio_fade_ms: 1000,
            scene: String::new(),
        }
    }
}

impl CollectionDesc {
    pub fn current_scene(&self) -> Option<&SceneDesc> {
        self.scenes.iter().find(|s| s.id == self.current).or_else(|| self.scenes.first())
    }
}

#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct SceneDesc {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub items: Vec<ItemDesc>,
    /// Overrides the default transition when switching *to* this scene.
    #[serde(default)]
    pub transition: Option<TransitionDesc>,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ItemDesc {
    pub id: String,
    pub source: SourceDesc,
    #[serde(default)]
    pub transform: Transform,
    #[serde(default = "yes")]
    pub visible: bool,
    /// Audio settings for sources that play sound (Media).
    #[serde(default)]
    pub audio: ItemAudio,
    /// Filters and effects, applied in order (see effects.rs).
    #[serde(default)]
    pub effects: Vec<crate::effects::EffectDesc>,
    /// Animation when the item is shown / hidden.
    #[serde(default)]
    pub show_anim: crate::motion::ItemAnim,
    #[serde(default)]
    pub hide_anim: crate::motion::ItemAnim,
    /// Placement on the vertical canvas.
    #[serde(default)]
    pub vertical: Option<VerticalItem>,
    /// Rounded corners, in canvas pixels.
    #[serde(default)]
    pub corner_radius: f32,
    /// Only on the vertical canvas: left out of the main picture (and its outputs).
    #[serde(default)]
    pub main_hidden: bool,
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ItemAudio {
    pub volume: f32,
    pub muted: bool,
    /// Bit 0 = track 1 … bit 5 = track 6.
    pub tracks: u8,
    /// Heard on the monitoring device (like a mixer strip's Monitor setting).
    pub monitor: crate::audio::MonitorMode,
}

impl Default for ItemAudio {
    fn default() -> Self {
        Self { volume: 1.0, muted: false, tracks: 1, monitor: crate::audio::MonitorMode::Off }
    }
}

fn yes() -> bool {
    true
}

fn five() -> f32 {
    5.0
}

fn white() -> String {
    "#ffffffff".into()
}

fn black() -> String {
    "#000000ff".into()
}

/// What a source is. The engine rebuilds a source when this changes.
#[derive(Deserialize, Debug, Clone, PartialEq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum SourceDesc {
    #[serde(rename_all = "camelCase")]
    Display { display_index: u32 },
    /// One image, or a slideshow when `paths` has more. An animated GIF plays like Media.
    #[serde(rename_all = "camelCase")]
    Image {
        path: String,
        /// More images: turns the source into a slideshow.
        #[serde(default)]
        paths: Vec<String>,
        /// Seconds per slide.
        #[serde(default = "five")]
        interval: f32,
        #[serde(default)]
        shuffle: bool,
    },
    /// Video / GIF files: one file or a playlist.
    #[serde(rename_all = "camelCase")]
    Media {
        paths: Vec<String>,
        #[serde(default = "yes")]
        looping: bool,
        #[serde(default)]
        restart_on_show: bool,
    },
    #[serde(rename_all = "camelCase")]
    Text {
        #[serde(default)]
        text: String,
        /// Read the text from this file instead (re-read when it changes, e.g. "now playing").
        #[serde(default)]
        file: String,
        #[serde(default)]
        font: String,
        #[serde(default = "default_text_size")]
        size: f32,
        #[serde(default)]
        bold: bool,
        #[serde(default)]
        italic: bool,
        #[serde(default = "white")]
        color: String,
        /// Bottom colour of a gradient ("" = none).
        #[serde(default)]
        gradient: String,
        #[serde(default)]
        outline: f32,
        #[serde(default = "black")]
        outline_color: String,
        #[serde(default)]
        shadow: bool,
        #[serde(default = "black")]
        shadow_color: String,
        #[serde(default)]
        align: String,
        #[serde(default)]
        wrap: u32,
        /// Live captions (0.23): shows the newest caption lines instead of `text`.
        #[serde(default)]
        captions: bool,
        /// Captions: how many lines.
        #[serde(default)]
        lines: u32,
    },
    /// One window, found by executable + title (title can change, e.g. browser tabs).
    #[serde(rename_all = "camelCase")]
    Window {
        #[serde(default)]
        title: String,
        #[serde(default)]
        process: String,
        #[serde(default = "yes")]
        cursor: bool,
    },
    /// A game: "auto" follows whatever fullscreen app is in front; "window" a specific one.
    #[serde(rename_all = "camelCase")]
    Game {
        #[serde(default)]
        mode: String,
        #[serde(default)]
        title: String,
        #[serde(default)]
        process: String,
        #[serde(default)]
        cursor: bool,
    },
    #[serde(rename_all = "camelCase")]
    Color { color: String, width: u32, height: u32 },
    /// A web page rendered by the UI process; `id` names the page, frames arrive by that id.
    /// The other fields live here so a change (new URL, size, CSS) makes a fresh source.
    #[serde(rename_all = "camelCase")]
    Browser {
        id: String,
        #[serde(default)]
        url: String,
        #[serde(default = "browser_width")]
        width: u32,
        #[serde(default = "browser_height")]
        height: u32,
        #[serde(default)]
        css: String,
    },
    /// A webcam or capture card. `device` is the id from listCameras(); empty = first camera.
    /// `width`/`height`/`fps` of 0 mean "best the camera offers".
    #[serde(rename_all = "camelCase")]
    Camera {
        #[serde(default)]
        device: String,
        #[serde(default)]
        width: u32,
        #[serde(default)]
        height: u32,
        #[serde(default)]
        fps: u32,
        /// Close the camera when it isn't visible in the live scene (turns its light off).
        #[serde(default = "yes")]
        deactivate_when_hidden: bool,
    },
}

fn browser_width() -> u32 {
    800
}

fn browser_height() -> u32 {
    600
}

fn default_text_size() -> f32 {
    64.0
}

impl SourceDesc {
    /// Identical sources (same type and settings) share one running capture.
    pub fn key(&self) -> String {
        match self {
            // Whether it turns off when hidden doesn't change the capture itself: one camera, one
            // capture, so toggling it (or two scenes that differ only in that) never reopens it.
            SourceDesc::Camera { device, width, height, fps, .. } => format!("Camera {{ device: {device:?}, width: {width}, height: {height}, fps: {fps} }}"),
            _ => format!("{self:?}"),
        }
    }
}

/// Placement of an item on the canvas, in canvas pixels.
/// `x`/`y` is the top-left of the unrotated box; rotation (degrees) is around the box centre.
/// Crop is in source pixels and is applied before scaling.
#[derive(Deserialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Transform {
    pub x: f32,
    pub y: f32,
    pub scale_x: f32,
    pub scale_y: f32,
    pub rotation: f32,
    pub crop_left: f32,
    pub crop_top: f32,
    pub crop_right: f32,
    pub crop_bottom: f32,
}

impl Default for Transform {
    fn default() -> Self {
        Self {
            x: 0.0,
            y: 0.0,
            scale_x: 1.0,
            scale_y: 1.0,
            rotation: 0.0,
            crop_left: 0.0,
            crop_top: 0.0,
            crop_right: 0.0,
            crop_bottom: 0.0,
        }
    }
}

/// Parse "#rrggbb" or "#rrggbbaa" into RGBA bytes.
pub fn parse_color(s: &str) -> Option<[u8; 4]> {
    let hex = s.trim().trim_start_matches('#');
    let byte = |i: usize| u8::from_str_radix(hex.get(i..i + 2)?, 16).ok();
    match hex.len() {
        6 => Some([byte(0)?, byte(2)?, byte(4)?, 255]),
        8 => Some([byte(0)?, byte(2)?, byte(4)?, byte(6)?]),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_collection_json() {
        let json = r##"{"current":"s2","scenes":[{"id":"s1","items":[]},{"id":"s2","items":[
            {"id":"a","source":{"type":"color","color":"#ff000080","width":100,"height":50},
             "transform":{"x":10,"scaleX":2},"visible":false},
            {"id":"b","source":{"type":"display","displayIndex":2}},
            {"id":"c","source":{"type":"image","path":"C:\\x.png"},"audio":{"volume":0.5}},
            {"id":"d","source":{"type":"camera","device":"cam1","width":1280,"height":720,"fps":30}}
        ]}]}"##;
        let collection: CollectionDesc = serde_json::from_str(json).unwrap();
        let scene = collection.current_scene().unwrap();
        assert_eq!(scene.id, "s2");
        assert_eq!(scene.items.len(), 4);
        assert_eq!(scene.items[2].audio, ItemAudio { volume: 0.5, muted: false, tracks: 1, monitor: crate::audio::MonitorMode::Off });
        assert_eq!(collection.transition.kind, "fade");
        assert_eq!(
            scene.items[3].source,
            SourceDesc::Camera { device: "cam1".into(), width: 1280, height: 720, fps: 30, deactivate_when_hidden: true }
        );
        assert_eq!(scene.items[0].transform.x, 10.0);
        assert_eq!(scene.items[0].transform.scale_x, 2.0);
        assert_eq!(scene.items[0].transform.scale_y, 1.0);
        assert!(!scene.items[0].visible);
        assert!(scene.items[1].visible);
        assert_eq!(scene.items[1].source, SourceDesc::Display { display_index: 2 });
    }

    #[test]
    fn camera_key_ignores_off_when_hidden() {
        let a = SourceDesc::Camera { device: "cam1".into(), width: 1920, height: 1080, fps: 60, deactivate_when_hidden: true };
        let b = SourceDesc::Camera { device: "cam1".into(), width: 1920, height: 1080, fps: 60, deactivate_when_hidden: false };
        let kept = KeepCamera { device: "cam1".into(), width: 1920, height: 1080, fps: 60 };
        assert_eq!(a.key(), b.key());
        assert_eq!(a.key(), kept.desc().key());
        let other = SourceDesc::Camera { device: "cam1".into(), width: 1280, height: 720, fps: 60, deactivate_when_hidden: true };
        assert_ne!(a.key(), other.key());
        let c: CollectionDesc = serde_json::from_str(r#"{"keepCameras":[{"device":"cam1","width":1920,"height":1080,"fps":60}]}"#).unwrap();
        assert_eq!(c.keep_cameras, vec![kept]);
    }

    #[test]
    fn colors() {
        assert_eq!(parse_color("#ff8000"), Some([255, 128, 0, 255]));
        assert_eq!(parse_color("11223344"), Some([0x11, 0x22, 0x33, 0x44]));
        assert_eq!(parse_color("#zz0000"), None);
    }
}
