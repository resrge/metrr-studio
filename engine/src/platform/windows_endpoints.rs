//! Turn Windows audio endpoint ids (what OBS saves, e.g. "{0.0.1.00000000}.{…}") into the
//! device names Metrr's mixer uses. Runs on a thread of its own with its own COM apartment.

use windows::core::{HSTRING, PWSTR};
use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
use windows::Win32::Media::Audio::{IMMDeviceEnumerator, MMDeviceEnumerator};
use windows::Win32::System::Com::StructuredStorage::{PropVariantClear, PropVariantToStringAlloc};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED, STGM_READ};

fn name_of(enumerator: &IMMDeviceEnumerator, id: &str) -> Option<String> {
    unsafe {
        let device = enumerator.GetDevice(&HSTRING::from(id)).ok()?;
        let store = device.OpenPropertyStore(STGM_READ).ok()?;
        let mut value = store.GetValue(&PKEY_Device_FriendlyName).ok()?;
        let text: Option<PWSTR> = PropVariantToStringAlloc(&value).ok();
        let _ = PropVariantClear(&mut value);
        let text = text?;
        let name = text.to_string().ok();
        CoTaskMemFree(Some(text.0 as *const _));
        name
    }
}

/// One name per id ("" when unknown or the device is gone).
pub fn audio_endpoint_names(ids: Vec<String>) -> Vec<String> {
    let fallback = vec![String::new(); ids.len()];
    std::thread::spawn(move || {
        std::panic::catch_unwind(move || unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let names = match CoCreateInstance::<_, IMMDeviceEnumerator>(&MMDeviceEnumerator, None, CLSCTX_ALL) {
                Ok(enumerator) => ids.iter().map(|id| name_of(&enumerator, id).unwrap_or_default()).collect(),
                Err(_) => vec![String::new(); ids.len()],
            };
            CoUninitialize();
            names
        })
        .ok()
    })
    .join()
    .ok()
    .flatten()
    .unwrap_or(fallback)
}
