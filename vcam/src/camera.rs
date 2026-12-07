//! The COM side: class factory → IMFActivate → IMFMediaSource with one NV12 stream.

use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicIsize, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use windows::core::{implement, IUnknown, Interface, Ref, Result, BOOL, GUID, HRESULT, PCWSTR};
use windows::Win32::Foundation::{CloseHandle, LocalFree, CLASS_E_CLASSNOTAVAILABLE, CLASS_E_NOAGGREGATION, ERROR_ALREADY_EXISTS, ERROR_SET_NOT_FOUND, E_INVALIDARG, E_POINTER, GetLastError, HANDLE, HLOCAL, HMODULE, INVALID_HANDLE_VALUE, S_FALSE, S_OK};
use windows::Win32::Media::KernelStreaming::{IKsControl, IKsControl_Impl, KSIDENTIFIER, PINNAME_VIDEO_CAPTURE};
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::Security::Authorization::{ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1};
use windows::Win32::Security::{PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES};
use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
use windows::Win32::System::Com::{IClassFactory, IClassFactory_Impl};
use windows::Win32::System::LibraryLoader::GetModuleFileNameW;
use windows::Win32::System::Memory::{CreateFileMappingW, MapViewOfFile, UnmapViewOfFile, FILE_MAP_ALL_ACCESS, MEMORY_MAPPED_VIEW_ADDRESS, PAGE_READWRITE};
use windows::Win32::System::Registry::{RegCloseKey, RegCreateKeyExW, RegDeleteTreeW, RegSetValueExW, HKEY, HKEY_LOCAL_MACHINE, KEY_WRITE, REG_OPTION_NON_VOLATILE, REG_SZ};

use crate::shm;

pub const CLSID: GUID = GUID::from_u128(shm::CLSID_U128);
/// olectl.h: "couldn't register the class".
const SELFREG_E_CLASS: HRESULT = HRESULT(0x8004_0201_u32 as i32);
const FRAME_100NS: i64 = 10_000_000 / shm::FPS as i64;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// A COM pointer argument as its raw pointer (for passing straight on).
fn raw<T: Interface>(r: &Ref<T>) -> *mut c_void {
    r.as_ref().map_or(std::ptr::null_mut(), |i| i.as_raw())
}

fn not_found() -> windows::core::Error {
    HRESULT::from_win32(ERROR_SET_NOT_FOUND.0).into()
}

// ---------------------------------------------------------------------------------------------
// Shared memory (the camera makes it; Metrr writes into it)
// ---------------------------------------------------------------------------------------------

struct Shm {
    handle: HANDLE,
    view: MEMORY_MAPPED_VIEW_ADDRESS,
}
unsafe impl Send for Shm {}

impl Shm {
    fn create() -> Option<Self> {
        unsafe {
            // Everyone may read and write: it only ever holds the camera picture.
            let mut sd = PSECURITY_DESCRIPTOR::default();
            let sddl = wide("D:(A;;GA;;;WD)(A;;GA;;;SY)(A;;GA;;;LS)");
            ConvertStringSecurityDescriptorToSecurityDescriptorW(PCWSTR(sddl.as_ptr()), SDDL_REVISION_1, &mut sd, None).ok()?;
            let sa = SECURITY_ATTRIBUTES { nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32, lpSecurityDescriptor: sd.0, bInheritHandle: BOOL(0) };
            let mut made = None;
            for name in [shm::NAME_GLOBAL, shm::NAME_LOCAL] {
                let n = wide(name);
                if let Ok(h) = CreateFileMappingW(INVALID_HANDLE_VALUE, Some(&sa), PAGE_READWRITE, 0, shm::SIZE as u32, PCWSTR(n.as_ptr())) {
                    let existed = GetLastError() == ERROR_ALREADY_EXISTS;
                    made = Some((h, existed));
                    break;
                }
            }
            let _ = LocalFree(Some(HLOCAL(sd.0)));
            let (handle, existed) = made?;
            let view = MapViewOfFile(handle, FILE_MAP_ALL_ACCESS, 0, 0, shm::SIZE);
            if view.Value.is_null() {
                let _ = CloseHandle(handle);
                return None;
            }
            let base = view.Value as *mut u8;
            if !existed || !shm::ready(base) {
                shm::init(base);
            }
            Some(Self { handle, view })
        }
    }
    fn base(&self) -> *mut u8 {
        self.view.Value as *mut u8
    }
}

impl Drop for Shm {
    fn drop(&mut self) {
        unsafe {
            let _ = UnmapViewOfFile(self.view);
            let _ = CloseHandle(self.handle);
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Class factory
// ---------------------------------------------------------------------------------------------

#[implement(IClassFactory)]
struct Factory;

impl IClassFactory_Impl for Factory_Impl {
    fn CreateInstance(&self, outer: Ref<IUnknown>, riid: *const GUID, ppv: *mut *mut c_void) -> Result<()> {
        if ppv.is_null() {
            return Err(E_POINTER.into());
        }
        unsafe { *ppv = std::ptr::null_mut() };
        if outer.is_some() {
            return Err(CLASS_E_NOAGGREGATION.into());
        }
        let activate: IMFActivate = Activator::new()?.into();
        unsafe { activate.query(riid, ppv).ok() }
    }
    fn LockServer(&self, _lock: BOOL) -> Result<()> {
        Ok(())
    }
}

// ---------------------------------------------------------------------------------------------
// Activator: what the camera service makes first; it makes the media source.
// ---------------------------------------------------------------------------------------------

#[implement(IMFActivate)]
struct Activator {
    attrs: IMFAttributes,
    source: Mutex<Option<IMFMediaSource>>,
}

fn new_attributes(size: u32) -> Result<IMFAttributes> {
    let mut a = None;
    unsafe { MFCreateAttributes(&mut a, size)? };
    a.ok_or_else(|| E_POINTER.into())
}

impl Activator {
    fn new() -> Result<Self> {
        let attrs = new_attributes(2)?;
        unsafe {
            attrs.SetUINT32(&MF_VIRTUALCAMERA_PROVIDE_ASSOCIATED_CAMERA_SOURCES, 1)?;
            attrs.SetGUID(&MFT_TRANSFORM_CLSID_Attribute, &CLSID)?;
        }
        Ok(Self { attrs, source: Mutex::new(None) })
    }
}

impl IMFActivate_Impl for Activator_Impl {
    fn ActivateObject(&self, riid: *const GUID, ppv: *mut *mut c_void) -> Result<()> {
        if ppv.is_null() {
            return Err(E_POINTER.into());
        }
        let mut slot = self.source.lock().unwrap_or_else(|p| p.into_inner());
        if slot.is_none() {
            *slot = Some(Source::create(&self.attrs)?);
        }
        let source = slot.as_ref().ok_or(windows::core::Error::from(E_POINTER))?;
        unsafe { source.query(riid, ppv).ok() }
    }
    fn ShutdownObject(&self) -> Result<()> {
        if let Some(s) = self.source.lock().unwrap_or_else(|p| p.into_inner()).take() {
            unsafe {
                let _ = s.Shutdown();
            }
        }
        Ok(())
    }
    fn DetachObject(&self) -> Result<()> {
        self.source.lock().unwrap_or_else(|p| p.into_inner()).take();
        Ok(())
    }
}

/// IMFAttributes, passed straight to the activator's own attribute store.
macro_rules! forward_attributes {
    ($impl:ident, $field:ident) => {
        impl IMFAttributes_Impl for $impl {
            fn GetItem(&self, k: *const GUID, v: *mut PROPVARIANT) -> Result<()> {
                unsafe { self.$field.GetItem(k, Some(v)) }
            }
            fn GetItemType(&self, k: *const GUID) -> Result<MF_ATTRIBUTE_TYPE> {
                unsafe { self.$field.GetItemType(k) }
            }
            fn CompareItem(&self, k: *const GUID, v: *const PROPVARIANT) -> Result<BOOL> {
                unsafe { self.$field.CompareItem(k, v) }
            }
            fn Compare(&self, theirs: Ref<IMFAttributes>, t: MF_ATTRIBUTES_MATCH_TYPE) -> Result<BOOL> {
                let mut r = BOOL(0);
                unsafe { (Interface::vtable(&self.$field).Compare)(self.$field.as_raw(), raw(&theirs), t, &mut r).ok()? };
                Ok(r)
            }
            fn GetUINT32(&self, k: *const GUID) -> Result<u32> {
                unsafe { self.$field.GetUINT32(k) }
            }
            fn GetUINT64(&self, k: *const GUID) -> Result<u64> {
                unsafe { self.$field.GetUINT64(k) }
            }
            fn GetDouble(&self, k: *const GUID) -> Result<f64> {
                unsafe { self.$field.GetDouble(k) }
            }
            fn GetGUID(&self, k: *const GUID) -> Result<GUID> {
                unsafe { self.$field.GetGUID(k) }
            }
            fn GetStringLength(&self, k: *const GUID) -> Result<u32> {
                unsafe { self.$field.GetStringLength(k) }
            }
            fn GetString(&self, k: *const GUID, buf: windows::core::PWSTR, size: u32, len: *mut u32) -> Result<()> {
                unsafe { (Interface::vtable(&self.$field).GetString)(self.$field.as_raw(), k, buf, size, len).ok() }
            }
            fn GetAllocatedString(&self, k: *const GUID, v: *mut windows::core::PWSTR, len: *mut u32) -> Result<()> {
                unsafe { self.$field.GetAllocatedString(k, v, len) }
            }
            fn GetBlobSize(&self, k: *const GUID) -> Result<u32> {
                unsafe { self.$field.GetBlobSize(k) }
            }
            fn GetBlob(&self, k: *const GUID, buf: *mut u8, size: u32, len: *mut u32) -> Result<()> {
                unsafe { (Interface::vtable(&self.$field).GetBlob)(self.$field.as_raw(), k, buf, size, len).ok() }
            }
            fn GetAllocatedBlob(&self, k: *const GUID, buf: *mut *mut u8, len: *mut u32) -> Result<()> {
                unsafe { self.$field.GetAllocatedBlob(k, buf, len) }
            }
            fn GetUnknown(&self, k: *const GUID, riid: *const GUID, ppv: *mut *mut c_void) -> Result<()> {
                unsafe { (Interface::vtable(&self.$field).GetUnknown)(self.$field.as_raw(), k, riid, ppv).ok() }
            }
            fn SetItem(&self, k: *const GUID, v: *const PROPVARIANT) -> Result<()> {
                unsafe { self.$field.SetItem(k, v) }
            }
            fn DeleteItem(&self, k: *const GUID) -> Result<()> {
                unsafe { self.$field.DeleteItem(k) }
            }
            fn DeleteAllItems(&self) -> Result<()> {
                unsafe { self.$field.DeleteAllItems() }
            }
            fn SetUINT32(&self, k: *const GUID, v: u32) -> Result<()> {
                unsafe { self.$field.SetUINT32(k, v) }
            }
            fn SetUINT64(&self, k: *const GUID, v: u64) -> Result<()> {
                unsafe { self.$field.SetUINT64(k, v) }
            }
            fn SetDouble(&self, k: *const GUID, v: f64) -> Result<()> {
                unsafe { self.$field.SetDouble(k, v) }
            }
            fn SetGUID(&self, k: *const GUID, v: *const GUID) -> Result<()> {
                unsafe { self.$field.SetGUID(k, v) }
            }
            fn SetString(&self, k: *const GUID, v: &PCWSTR) -> Result<()> {
                unsafe { self.$field.SetString(k, *v) }
            }
            fn SetBlob(&self, k: *const GUID, buf: *const u8, size: u32) -> Result<()> {
                unsafe { (Interface::vtable(&self.$field).SetBlob)(self.$field.as_raw(), k, buf, size).ok() }
            }
            fn SetUnknown(&self, k: *const GUID, v: Ref<IUnknown>) -> Result<()> {
                unsafe { (Interface::vtable(&self.$field).SetUnknown)(self.$field.as_raw(), k, raw(&v)).ok() }
            }
            fn LockStore(&self) -> Result<()> {
                unsafe { self.$field.LockStore() }
            }
            fn UnlockStore(&self) -> Result<()> {
                unsafe { self.$field.UnlockStore() }
            }
            fn GetCount(&self) -> Result<u32> {
                unsafe { self.$field.GetCount() }
            }
            fn GetItemByIndex(&self, i: u32, k: *mut GUID, v: *mut PROPVARIANT) -> Result<()> {
                unsafe { self.$field.GetItemByIndex(i, k, Some(v)) }
            }
            fn CopyAllItems(&self, dest: Ref<IMFAttributes>) -> Result<()> {
                unsafe { (Interface::vtable(&self.$field).CopyAllItems)(self.$field.as_raw(), raw(&dest)).ok() }
            }
        }
    };
}
forward_attributes!(Activator_Impl, attrs);

/// IMFMediaEventGenerator through an event queue (source and stream both have one).
macro_rules! forward_events {
    ($impl:ident) => {
        impl IMFMediaEventGenerator_Impl for $impl {
            fn GetEvent(&self, flags: MEDIA_EVENT_GENERATOR_GET_EVENT_FLAGS) -> Result<IMFMediaEvent> {
                self.alive()?;
                unsafe { self.queue.GetEvent(flags.0 as u32) }
            }
            fn BeginGetEvent(&self, cb: Ref<IMFAsyncCallback>, state: Ref<IUnknown>) -> Result<()> {
                self.alive()?;
                unsafe { (Interface::vtable(&self.queue).BeginGetEvent)(self.queue.as_raw(), raw(&cb), raw(&state)).ok() }
            }
            fn EndGetEvent(&self, result: Ref<IMFAsyncResult>) -> Result<IMFMediaEvent> {
                self.alive()?;
                unsafe { self.queue.EndGetEvent(result.ok()?) }
            }
            fn QueueEvent(&self, met: u32, ext: *const GUID, hr: HRESULT, v: *const PROPVARIANT) -> Result<()> {
                self.alive()?;
                unsafe { self.queue.QueueEventParamVar(met, ext, hr, v) }
            }
        }
    };
}

// ---------------------------------------------------------------------------------------------
// Media source
// ---------------------------------------------------------------------------------------------

#[implement(IMFMediaSourceEx, IMFGetService, IKsControl)]
struct Source {
    attrs: IMFAttributes,
    queue: IMFMediaEventQueue,
    descriptor: IMFPresentationDescriptor,
    stream: windows::core::ComObject<Stream>,
    shut: AtomicBool,
}

impl Source {
    fn create(activator_attrs: &IMFAttributes) -> Result<IMFMediaSource> {
        let attrs = new_attributes(4)?;
        unsafe { activator_attrs.CopyAllItems(&attrs)? };
        let stream = windows::core::ComObject::new(Stream::new()?);
        let descriptor = unsafe { MFCreatePresentationDescriptor(Some(&[Some(stream.descriptor.clone())]))? };
        unsafe { descriptor.SelectStream(0)? };
        let queue = unsafe { MFCreateEventQueue()? };
        let source = windows::core::ComObject::new(Source { attrs, queue, descriptor, stream: stream.clone(), shut: AtomicBool::new(false) });
        let ex: IMFMediaSourceEx = source.to_interface();
        let iface: IMFMediaSource = ex.into();
        *stream.source.lock().unwrap_or_else(|p| p.into_inner()) = Some(iface.clone());
        Ok(iface)
    }
    fn alive(&self) -> Result<()> {
        if self.shut.load(Ordering::Acquire) {
            Err(MF_E_SHUTDOWN.into())
        } else {
            Ok(())
        }
    }
}

forward_events!(Source_Impl);

impl IMFMediaSource_Impl for Source_Impl {
    fn GetCharacteristics(&self) -> Result<u32> {
        self.alive()?;
        Ok(MFMEDIASOURCE_IS_LIVE.0 as u32)
    }
    fn CreatePresentationDescriptor(&self) -> Result<IMFPresentationDescriptor> {
        self.alive()?;
        unsafe { self.descriptor.Clone() }
    }
    fn Start(&self, pd: Ref<IMFPresentationDescriptor>, _format: *const GUID, start: *const PROPVARIANT) -> Result<()> {
        self.alive()?;
        let pd = pd.ok()?;
        let mut selected = BOOL(0);
        let mut sd = None;
        unsafe { pd.GetStreamDescriptorByIndex(0, &mut selected, &mut sd)? };
        if selected.as_bool() {
            let was_running = self.stream.state.load(Ordering::Acquire) == MF_STREAM_STATE_RUNNING.0;
            let unk: IUnknown = self.stream.to_interface();
            let event = if was_running { MEUpdatedStream } else { MENewStream };
            unsafe { self.queue.QueueEventParamUnk(event.0 as u32, &GUID::zeroed(), S_OK, &unk)? };
            self.stream.start()?;
        }
        unsafe { self.queue.QueueEventParamVar(MESourceStarted.0 as u32, &GUID::zeroed(), S_OK, start) }
    }
    fn Stop(&self) -> Result<()> {
        self.alive()?;
        self.stream.stop()?;
        unsafe { self.queue.QueueEventParamVar(MESourceStopped.0 as u32, &GUID::zeroed(), S_OK, std::ptr::null()) }
    }
    fn Pause(&self) -> Result<()> {
        self.alive()?;
        Err(MF_E_INVALID_STATE_TRANSITION.into())
    }
    fn Shutdown(&self) -> Result<()> {
        if self.shut.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        unsafe {
            let _ = self.queue.Shutdown();
        }
        self.stream.shutdown();
        Ok(())
    }
}

impl IMFMediaSourceEx_Impl for Source_Impl {
    fn GetSourceAttributes(&self) -> Result<IMFAttributes> {
        self.alive()?;
        Ok(self.attrs.clone())
    }
    fn GetStreamAttributes(&self, id: u32) -> Result<IMFAttributes> {
        self.alive()?;
        if id != 0 {
            return Err(E_INVALIDARG.into());
        }
        Ok(self.stream.attrs.clone())
    }
    fn SetD3DManager(&self, _manager: Ref<IUnknown>) -> Result<()> {
        // Frames are made in system memory.
        self.alive()
    }
}

impl IMFGetService_Impl for Source_Impl {
    fn GetService(&self, _service: *const GUID, _riid: *const GUID, _ppv: *mut *mut c_void) -> Result<()> {
        Err(MF_E_UNSUPPORTED_SERVICE.into())
    }
}

impl IKsControl_Impl for Source_Impl {
    fn KsProperty(&self, _p: *const KSIDENTIFIER, _pl: u32, _d: *mut c_void, _dl: u32, _r: *mut u32) -> Result<()> {
        Err(not_found())
    }
    fn KsMethod(&self, _m: *const KSIDENTIFIER, _ml: u32, _d: *mut c_void, _dl: u32, _r: *mut u32) -> Result<()> {
        Err(not_found())
    }
    fn KsEvent(&self, _e: *const KSIDENTIFIER, _el: u32, _d: *mut c_void, _dl: u32, _r: *mut u32) -> Result<()> {
        Err(not_found())
    }
}

// ---------------------------------------------------------------------------------------------
// Video stream: 1920x1080 NV12 at 30 fps
// ---------------------------------------------------------------------------------------------

#[implement(IMFMediaStream2, IKsControl)]
struct Stream {
    attrs: IMFAttributes,
    queue: IMFMediaEventQueue,
    descriptor: IMFStreamDescriptor,
    source: Mutex<Option<IMFMediaSource>>,
    state: AtomicI32,
    shut: AtomicBool,
    shm: Mutex<Option<Shm>>,
    frame: Mutex<Vec<u8>>,
    last: Mutex<Option<Instant>>,
    /// When we last tried to make the shared memory (it's retried now and then if it failed).
    tried: AtomicIsize,
}

fn pack(hi: u32, lo: u32) -> u64 {
    (u64::from(hi) << 32) | u64::from(lo)
}

impl Stream {
    fn new() -> Result<Self> {
        unsafe {
            let mt = MFCreateMediaType()?;
            mt.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
            mt.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12)?;
            mt.SetUINT64(&MF_MT_FRAME_SIZE, pack(shm::WIDTH, shm::HEIGHT))?;
            mt.SetUINT64(&MF_MT_FRAME_RATE, pack(shm::FPS, 1))?;
            mt.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack(1, 1))?;
            mt.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
            mt.SetUINT32(&MF_MT_ALL_SAMPLES_INDEPENDENT, 1)?;
            mt.SetUINT32(&MF_MT_DEFAULT_STRIDE, shm::WIDTH)?;
            mt.SetUINT32(&MF_MT_AVG_BITRATE, shm::WIDTH * shm::HEIGHT * 12 * shm::FPS)?;
            let descriptor = MFCreateStreamDescriptor(0, &[Some(mt.clone())])?;
            let handler = descriptor.GetMediaTypeHandler()?;
            handler.SetCurrentMediaType(&mt)?;
            let attrs: IMFAttributes = descriptor.cast()?;
            attrs.SetGUID(&MF_DEVICESTREAM_STREAM_CATEGORY, &PINNAME_VIDEO_CAPTURE)?;
            attrs.SetUINT32(&MF_DEVICESTREAM_STREAM_ID, 0)?;
            attrs.SetUINT32(&MF_DEVICESTREAM_FRAMESERVER_SHARED, 1)?;
            attrs.SetUINT32(&MF_DEVICESTREAM_ATTRIBUTE_FRAMESOURCE_TYPES, MFFrameSourceTypes_Color.0 as u32)?;
            let queue = MFCreateEventQueue()?;
            Ok(Self {
                attrs,
                queue,
                descriptor,
                source: Mutex::new(None),
                state: AtomicI32::new(MF_STREAM_STATE_STOPPED.0),
                shut: AtomicBool::new(false),
                shm: Mutex::new(None),
                frame: Mutex::new(vec![0u8; shm::FRAME]),
                last: Mutex::new(None),
                tried: AtomicIsize::new(-1),
            })
        }
    }
    fn alive(&self) -> Result<()> {
        if self.shut.load(Ordering::Acquire) {
            Err(MF_E_SHUTDOWN.into())
        } else {
            Ok(())
        }
    }
    fn start(&self) -> Result<()> {
        self.state.store(MF_STREAM_STATE_RUNNING.0, Ordering::Release);
        *self.last.lock().unwrap_or_else(|p| p.into_inner()) = None;
        unsafe { self.queue.QueueEventParamVar(MEStreamStarted.0 as u32, &GUID::zeroed(), S_OK, std::ptr::null()) }
    }
    fn stop(&self) -> Result<()> {
        self.state.store(MF_STREAM_STATE_STOPPED.0, Ordering::Release);
        unsafe { self.queue.QueueEventParamVar(MEStreamStopped.0 as u32, &GUID::zeroed(), S_OK, std::ptr::null()) }
    }
    fn shutdown(&self) {
        self.shut.store(true, Ordering::Release);
        unsafe {
            let _ = self.queue.Shutdown();
        }
        self.source.lock().unwrap_or_else(|p| p.into_inner()).take();
        self.shm.lock().unwrap_or_else(|p| p.into_inner()).take();
    }

    /// The newest picture from Metrr, or the idle picture when Metrr isn't sending.
    fn fill(&self, frame: &mut [u8]) {
        let mut shm = self.shm.lock().unwrap_or_else(|p| p.into_inner());
        if shm.is_none() {
            let now = (shm::now_ms() / 1000) as isize;
            if self.tried.swap(now, Ordering::AcqRel) != now {
                *shm = Shm::create();
            }
        }
        let fresh = shm.as_ref().and_then(|s| unsafe { shm::read(s.base(), frame) }).is_some_and(|(_, at)| shm::now_ms().saturating_sub(at) < shm::STALE_MS);
        if !fresh {
            shm::idle_frame(frame);
        }
    }
}

forward_events!(Stream_Impl);

impl IMFMediaStream_Impl for Stream_Impl {
    fn GetMediaSource(&self) -> Result<IMFMediaSource> {
        self.alive()?;
        self.source.lock().unwrap_or_else(|p| p.into_inner()).clone().ok_or_else(|| MF_E_SHUTDOWN.into())
    }
    fn GetStreamDescriptor(&self) -> Result<IMFStreamDescriptor> {
        self.alive()?;
        Ok(self.descriptor.clone())
    }
    fn RequestSample(&self, token: Ref<IUnknown>) -> Result<()> {
        self.alive()?;
        // One frame every 1/30 s: an app asking faster waits a little.
        {
            let mut last = self.last.lock().unwrap_or_else(|p| p.into_inner());
            let step = Duration::from_nanos(1_000_000_000 / u64::from(shm::FPS));
            if let Some(t) = *last {
                let due = t + step;
                let now = Instant::now();
                if due > now {
                    std::thread::sleep(due - now);
                }
            }
            *last = Some(Instant::now());
        }
        let mut frame = self.frame.lock().unwrap_or_else(|p| p.into_inner());
        self.fill(&mut frame);
        unsafe {
            let buffer = MFCreateMemoryBuffer(shm::FRAME as u32)?;
            let mut p = std::ptr::null_mut();
            buffer.Lock(&mut p, None, None)?;
            std::ptr::copy_nonoverlapping(frame.as_ptr(), p, shm::FRAME);
            buffer.Unlock()?;
            buffer.SetCurrentLength(shm::FRAME as u32)?;
            let sample = MFCreateSample()?;
            sample.AddBuffer(&buffer)?;
            sample.SetSampleTime(MFGetSystemTime())?;
            sample.SetSampleDuration(FRAME_100NS)?;
            if let Some(t) = token.as_ref() {
                sample.SetUnknown(&MFSampleExtension_Token, t)?;
            }
            self.queue.QueueEventParamUnk(MEMediaSample.0 as u32, &GUID::zeroed(), S_OK, &sample)
        }
    }
}

impl IMFMediaStream2_Impl for Stream_Impl {
    fn SetStreamState(&self, value: MF_STREAM_STATE) -> Result<()> {
        self.state.store(value.0, Ordering::Release);
        Ok(())
    }
    fn GetStreamState(&self) -> Result<MF_STREAM_STATE> {
        Ok(MF_STREAM_STATE(self.state.load(Ordering::Acquire)))
    }
}

impl IKsControl_Impl for Stream_Impl {
    fn KsProperty(&self, _p: *const KSIDENTIFIER, _pl: u32, _d: *mut c_void, _dl: u32, _r: *mut u32) -> Result<()> {
        Err(not_found())
    }
    fn KsMethod(&self, _m: *const KSIDENTIFIER, _ml: u32, _d: *mut c_void, _dl: u32, _r: *mut u32) -> Result<()> {
        Err(not_found())
    }
    fn KsEvent(&self, _e: *const KSIDENTIFIER, _el: u32, _d: *mut c_void, _dl: u32, _r: *mut u32) -> Result<()> {
        Err(not_found())
    }
}

// ---------------------------------------------------------------------------------------------
// DLL entry points
// ---------------------------------------------------------------------------------------------

static MODULE: AtomicIsize = AtomicIsize::new(0);

#[no_mangle]
pub extern "system" fn DllMain(module: HMODULE, reason: u32, _reserved: *mut c_void) -> BOOL {
    if reason == 1 {
        // DLL_PROCESS_ATTACH
        MODULE.store(module.0 as isize, Ordering::Release);
    }
    BOOL(1)
}

#[no_mangle]
pub unsafe extern "system" fn DllGetClassObject(clsid: *const GUID, riid: *const GUID, ppv: *mut *mut c_void) -> HRESULT {
    if ppv.is_null() || clsid.is_null() {
        return E_POINTER;
    }
    unsafe {
        *ppv = std::ptr::null_mut();
        if *clsid != CLSID {
            return CLASS_E_CLASSNOTAVAILABLE;
        }
        let factory: IClassFactory = Factory.into();
        factory.query(riid, ppv)
    }
}

#[no_mangle]
pub extern "system" fn DllCanUnloadNow() -> HRESULT {
    // Stay loaded: the camera service keeps us around anyway, and unloading under it is a crash.
    S_FALSE
}

fn module_path() -> Option<String> {
    let mut buf = [0u16; 1024];
    let n = unsafe { GetModuleFileNameW(Some(HMODULE(MODULE.load(Ordering::Acquire) as *mut c_void)), &mut buf) } as usize;
    (n > 0 && n < buf.len()).then(|| String::from_utf16_lossy(&buf[..n]))
}

fn set_string(key: HKEY, name: Option<&str>, value: &str) -> bool {
    let v = wide(value);
    let bytes = unsafe { std::slice::from_raw_parts(v.as_ptr() as *const u8, v.len() * 2) };
    let n = name.map(wide);
    let name_ptr = n.as_ref().map_or(PCWSTR::null(), |n| PCWSTR(n.as_ptr()));
    unsafe { RegSetValueExW(key, name_ptr, None, REG_SZ, Some(bytes)).is_ok() }
}

fn create_key(path: &str) -> Option<HKEY> {
    let p = wide(path);
    let mut key = HKEY::default();
    let r = unsafe { RegCreateKeyExW(HKEY_LOCAL_MACHINE, PCWSTR(p.as_ptr()), None, PCWSTR::null(), REG_OPTION_NON_VOLATILE, KEY_WRITE, None, &mut key, None) };
    r.is_ok().then_some(key)
}

/// regsvr32: HKLM\SOFTWARE\Classes\CLSID\{…}\InprocServer32 = this DLL (needs admin; the
/// camera service reads the machine-wide entry).
#[no_mangle]
pub extern "system" fn DllRegisterServer() -> HRESULT {
    let Some(path) = module_path() else { return SELFREG_E_CLASS };
    let base = format!("SOFTWARE\\Classes\\CLSID\\{}", shm::CLSID_STR);
    let ok = (|| {
        let k = create_key(&base)?;
        let a = set_string(k, None, shm::FRIENDLY_NAME);
        unsafe {
            let _ = RegCloseKey(k);
        }
        let k = create_key(&format!("{base}\\InprocServer32"))?;
        let b = set_string(k, None, &path) && set_string(k, Some("ThreadingModel"), "Both");
        unsafe {
            let _ = RegCloseKey(k);
        }
        (a && b).then_some(())
    })();
    if ok.is_some() {
        S_OK
    } else {
        SELFREG_E_CLASS
    }
}

#[no_mangle]
pub extern "system" fn DllUnregisterServer() -> HRESULT {
    let p = wide(&format!("SOFTWARE\\Classes\\CLSID\\{}", shm::CLSID_STR));
    let _ = unsafe { RegDeleteTreeW(HKEY_LOCAL_MACHINE, PCWSTR(p.as_ptr())) };
    S_OK
}
