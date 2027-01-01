//! The graphics adapters on this PC that can encode video, and how busy each one's encoder is (0.24).
//!
//! An encoder setting names a kind and, optionally, which one of that kind: "nvenc" (the first NVIDIA
//! GPU), "nvenc:1" (the second), "amf:0", "qsv:1"… The ordinal counts adapters of that maker in
//! Windows' order, so a PC with an RTX 5070 and a Ryzen's built-in graphics has "nvenc:0" and "amf:0".
//!
//! The load comes from Windows' own "GPU Engine" counters (what Task Manager's "Video Encode" graph
//! shows), so it works the same for NVIDIA, AMD and Intel, and counts other programs' encodes too.
//! There's no such counter on a Mac; the list and the load are empty there.

#[derive(Clone, Debug, PartialEq)]
pub struct Device {
    /// "nvenc", "amf" or "qsv".
    pub kind: &'static str,
    /// Which one of that kind (0 = the first).
    pub ordinal: u32,
    /// Windows' adapter index (DXGI).
    pub adapter: u32,
    pub name: String,
    /// "0x00000000_0x0000C6D3": how Windows' counters name this adapter.
    pub luid: String,
}

impl Device {
    /// "nvenc:1"
    pub fn id(&self) -> String {
        format!("{}:{}", self.kind, self.ordinal)
    }
}

/// "nvenc:1" → ("nvenc", Some(1)); "nvenc" → ("nvenc", None).
pub fn split(encoder: &str) -> (&str, Option<u32>) {
    match encoder.split_once(':') {
        Some((k, n)) => (k, n.trim().parse().ok()),
        None => (encoder, None),
    }
}

pub fn kind_for_vendor(vendor: u32) -> Option<&'static str> {
    match vendor {
        0x10DE => Some("nvenc"),
        0x1002 | 0x1022 => Some("amf"),
        0x8086 => Some("qsv"),
        _ => None,
    }
}

/// Give each adapter its ordinal within its kind, in the order given.
pub fn number(list: Vec<(u32, u32, String, String)>) -> Vec<Device> {
    let mut out: Vec<Device> = Vec::new();
    for (adapter, vendor, name, luid) in list {
        let Some(kind) = kind_for_vendor(vendor) else { continue };
        let ordinal = out.iter().filter(|d| d.kind == kind).count() as u32;
        out.push(Device { kind, ordinal, adapter, name, luid });
    }
    out
}

/// The adapters (cached: they don't change while Metrr runs).
pub fn devices() -> Vec<Device> {
    static CACHE: std::sync::OnceLock<Vec<Device>> = std::sync::OnceLock::new();
    CACHE.get_or_init(|| number(imp::adapters())).clone()
}

pub fn find(kind: &str, ordinal: u32) -> Option<Device> {
    devices().into_iter().find(|d| d.kind == kind && d.ordinal == ordinal)
}

/// Each adapter's video-encode load, 0–100 (luid, percent). Empty where Windows has no counters.
/// The first call only starts counting; ask about once a second.
pub fn encode_load() -> Vec<(String, f64)> {
    imp::encode_load()
}

/// "pid_1234_luid_0x00000000_0x0000C6D3_phys_0_eng_3_engtype_VideoEncode" → the luid and engine,
/// so readings from several programs on one engine add up.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn parse_instance(name: &str) -> Option<(String, String)> {
    let at = name.find("luid_")? + 5;
    let rest = &name[at..];
    let luid = rest.get(..21)?.to_string(); // 0x________ _ 0x________
    let eng = rest.find("eng_").map(|i| rest[i + 4..].split('_').next().unwrap_or("").to_string()).unwrap_or_default();
    Some((luid, eng))
}

/// Add up per-process readings per engine, then take each adapter's busiest encode engine.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn combine(readings: &[(String, f64)]) -> Vec<(String, f64)> {
    let mut engines: std::collections::BTreeMap<(String, String), f64> = std::collections::BTreeMap::new();
    for (name, v) in readings {
        if let Some(key) = parse_instance(name) {
            *engines.entry(key).or_default() += v.max(0.0);
        }
    }
    let mut out: std::collections::BTreeMap<String, f64> = std::collections::BTreeMap::new();
    for ((luid, _), v) in engines {
        let e = out.entry(luid).or_default();
        *e = e.max(v.min(100.0));
    }
    out.into_iter().collect()
}

#[cfg(windows)]
mod imp {
    use std::sync::Mutex;
    use windows::core::PCWSTR;
    use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE};
    use windows::Win32::System::Performance::{
        PdhAddEnglishCounterW, PdhCollectQueryData, PdhGetFormattedCounterArrayW, PdhOpenQueryW, PDH_FMT, PDH_FMT_COUNTERVALUE_ITEM_W, PDH_FMT_DOUBLE, PDH_HCOUNTER, PDH_HQUERY,
        PDH_MORE_DATA,
    };

    pub fn adapters() -> Vec<(u32, u32, String, String)> {
        let mut out = Vec::new();
        let Ok(factory) = (unsafe { CreateDXGIFactory1::<IDXGIFactory1>() }) else { return out };
        for i in 0..16u32 {
            let Ok(a) = (unsafe { factory.EnumAdapters1(i) }) else { break };
            let Ok(d) = (unsafe { a.GetDesc1() }) else { continue };
            if d.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0 {
                continue; // Microsoft Basic Render Driver
            }
            let len = d.Description.iter().position(|c| *c == 0).unwrap_or(d.Description.len());
            let name = String::from_utf16_lossy(&d.Description[..len]).trim().to_string();
            let luid = format!("0x{:08X}_0x{:08X}", d.AdapterLuid.HighPart as u32, d.AdapterLuid.LowPart);
            out.push((i, d.VendorId, name, luid));
        }
        out
    }

    struct Query {
        query: PDH_HQUERY,
        counter: PDH_HCOUNTER,
    }
    // Only ever used under the mutex below.
    unsafe impl Send for Query {}

    static QUERY: Mutex<Option<Query>> = Mutex::new(None);

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(Some(0)).collect()
    }

    pub fn encode_load() -> Vec<(String, f64)> {
        let mut g = QUERY.lock().unwrap_or_else(|e| e.into_inner());
        if g.is_none() {
            let mut query = PDH_HQUERY::default();
            let mut counter = PDH_HCOUNTER::default();
            let path = wide(r"\GPU Engine(*engtype_VideoEncode)\Utilization Percentage");
            unsafe {
                if PdhOpenQueryW(PCWSTR::null(), 0, &mut query) != 0 {
                    return Vec::new();
                }
                if PdhAddEnglishCounterW(query, PCWSTR(path.as_ptr()), 0, &mut counter) != 0 {
                    return Vec::new();
                }
                let _ = PdhCollectQueryData(query);
            }
            *g = Some(Query { query, counter });
            return Vec::new(); // a rate needs two samples
        }
        let q = g.as_ref().unwrap();
        let mut readings = Vec::new();
        unsafe {
            if PdhCollectQueryData(q.query) != 0 {
                return Vec::new();
            }
            let (mut size, mut count) = (0u32, 0u32);
            // NOCAP100: per-process readings can add up past 100 before we combine them.
            let fmt = PDH_FMT(PDH_FMT_DOUBLE.0 | 0x8000);
            if PdhGetFormattedCounterArrayW(q.counter, fmt, &mut size, &mut count, None) != PDH_MORE_DATA || size == 0 {
                return Vec::new();
            }
            let mut buf = vec![0u8; size as usize + 16];
            let items = buf.as_mut_ptr() as *mut PDH_FMT_COUNTERVALUE_ITEM_W;
            if PdhGetFormattedCounterArrayW(q.counter, fmt, &mut size, &mut count, Some(items)) != 0 {
                return Vec::new();
            }
            for i in 0..count as usize {
                let it = &*items.add(i);
                if it.FmtValue.CStatus != 0 && it.FmtValue.CStatus != 1 {
                    continue; // not a valid reading
                }
                let name = it.szName.to_string().unwrap_or_default();
                readings.push((name, it.FmtValue.Anonymous.doubleValue));
            }
        }
        super::combine(&readings)
    }
}

#[cfg(not(windows))]
mod imp {
    pub fn adapters() -> Vec<(u32, u32, String, String)> {
        Vec::new()
    }
    pub fn encode_load() -> Vec<(String, f64)> {
        Vec::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adapters_are_numbered_per_maker() {
        let d = number(vec![
            (0, 0x10DE, "NVIDIA GeForce RTX 5070".into(), "0x00000000_0x0000C6D3".into()),
            (1, 0x1002, "AMD Radeon(TM) Graphics".into(), "0x00000000_0x0000D1A0".into()),
            (2, 0x1414, "Microsoft Basic Render Driver".into(), "x".into()),
            (3, 0x10DE, "NVIDIA GeForce RTX 3050".into(), "0x00000000_0x0000E000".into()),
        ]);
        let ids: Vec<(String, u32)> = d.iter().map(|x| (x.id(), x.adapter)).collect();
        assert_eq!(ids, vec![("nvenc:0".into(), 0), ("amf:0".into(), 1), ("nvenc:1".into(), 3)]);
        assert_eq!(split("nvenc:1"), ("nvenc", Some(1)));
        assert_eq!(split("amf"), ("amf", None));
        assert_eq!(split("auto"), ("auto", None));
    }

    #[test]
    fn counter_readings_add_up_per_engine() {
        let r = vec![
            ("pid_100_luid_0x00000000_0x0000C6D3_phys_0_eng_3_engtype_VideoEncode".to_string(), 30.0),
            ("pid_200_luid_0x00000000_0x0000C6D3_phys_0_eng_3_engtype_VideoEncode".to_string(), 25.0),
            ("pid_200_luid_0x00000000_0x0000C6D3_phys_0_eng_4_engtype_VideoEncode".to_string(), 40.0),
            ("pid_300_luid_0x00000000_0x0000D1A0_phys_0_eng_1_engtype_VideoEncode".to_string(), 7.5),
            ("garbage".to_string(), 99.0),
        ];
        assert_eq!(combine(&r), vec![("0x00000000_0x0000C6D3".to_string(), 55.0), ("0x00000000_0x0000D1A0".to_string(), 7.5)]);
    }
}
