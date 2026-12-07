//! Metrr Virtual Camera (0.20): a Windows 11 virtual camera ("Metrr Virtual Camera") that shows
//! what Metrr Studio sends it. Video apps (Zoom, Discord, Teams, browsers…) pick it like a webcam.
//!
//! Windows runs this DLL inside its camera service (Frame Server) when an app opens the camera.
//! Metrr Studio registers the camera for the session with MFCreateVirtualCamera and writes frames
//! into shared memory (shm.rs); this media source reads the newest one for each sample asked for.
//! The DLL is registered once (regsvr32, done by the installer).
//!
//! Structure after Microsoft's VirtualCamera sample and smourier's VCamSample (MIT): an IMFActivate
//! that makes an IMFMediaSource with one NV12 video stream.

pub mod shm;

#[cfg(windows)]
mod camera;
#[cfg(windows)]
pub use camera::*;
pub use shm::{CLSID_STR, FRIENDLY_NAME};
